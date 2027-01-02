// SPDX-License-Identifier: LGPL-3.0-only
import type {
  EntityState,
  InboxBaseline,
  InboxOp,
  InboxSnapshot,
  OpenedEcho,
  ProjectRecord,
  ProjectSummary,
  ServerFrame,
  SessionSettlement,
  TaskRecord,
} from "@otk/protocol";
import { inboxSnapshotRecord } from "@otk/protocol";

export interface InboxPublication {
  value: InboxOp;
  directory?: string;
  sessionID?: string;
  taskID?: string;
}

export type EntityChange =
  | { kind: "upsert"; key: string; value: EntityState; sessionID?: string }
  | { kind: "remove"; key: string; sessionID?: string };

export interface InboxFlushBatch {
  readonly publications: readonly InboxPublication[];
  readonly entities: readonly EntityChange[];
  readonly entityRevision: number;
}

export interface InboxMaps {
  entities: Map<string, EntityState>;
  summaries: Map<string, ProjectSummary>;
  projects: Map<string, ProjectRecord>;
  tasks: Map<string, TaskRecord>;
  seen: Map<string, number>;
  finishes: Map<string, number>;
}
interface InboxAssembly {
  dirty: Map<string, { kind: keyof InboxMaps; id: string }>;
  overflow: boolean;
}

type InboxShared = Pick<
  InboxSnapshot,
  "projects" | "pathTemplates" | "discovered" | "summaries" | "discoveryError"
>;

/** Freeze owned copies, never a mutable object borrowed from an Inbox owner. */
function freezeInbox<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeInbox(child);
    Object.freeze(value);
  }
  return value;
}

function awaitInbox<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    void work.then(resolve, reject).finally(() =>
      signal.removeEventListener("abort", cancel)
    );
  });
}

export class InboxPublisher {
  #listeners = new Set<(frame: ServerFrame) => void>();
  readonly publications = new Set<
    (batch: InboxFlushBatch) => void
  >();
  #scheduled = false;
  #generation = crypto.randomUUID();
  #revision = 0;
  taskRevision = 0;
  entityRevision = 0;
  #pending = new Map<string, InboxPublication>();
  #entityPending = new Map<string, EntityChange>();
  #openedEchoes: OpenedEcho[] = [];
  #summaryPending = new Map<string, ProjectSummary | null>();
  #summaryRevision = 0;
  #wire?: {
    generation: string;
    revision: number;
    summaries: number;
    discovery: string;
    fields: Partial<Record<keyof InboxSnapshot, string>>;
  };
  #settlements = new Map<string, SessionSettlement>();
  #settlementPending = new Map<
    string,
    SessionSettlement | null
  >();
  #settlementRevision = 0;
  #shared?: InboxShared;
  #complete?: InboxBaseline;
  #building?: Promise<InboxBaseline>;
  #listingDirty = false;
  settlement(id: string, value?: SessionSettlement) {
    const before = this.#settlements.get(id);
    if (JSON.stringify(before) === JSON.stringify(value)) return;
    if (value) this.#settlements.set(id, value);
    else this.#settlements.delete(id);
    this.#settlementPending.set(id, value ?? null);
    this.#schedule();
  }
  /** Projection keys for the socket baseline, not a second entity store. */
  #assemblies = new Set<InboxAssembly>();
  constructor(
    private readonly o: {
      closed(): boolean;
      identity(): void;
      maps(): InboxMaps;
      templates(): readonly string[];
      discovered(): readonly string[];
      discoveryError(): string;
      snapshotRows(): number | undefined;
      snapshotPending(): number | undefined;
    },
  ) {}

  get generation(): string {
    return this.#generation;
  }
  get summaryRevision(): number {
    return this.#summaryRevision;
  }
  reset(): void {
    this.#wire = undefined;
    this.#generation = crypto.randomUUID();
    this.#revision = 0;
    this.taskRevision = 0;
    this.entityRevision = 0;
    this.#pending.clear();
    this.#entityPending.clear();
    this.#listingDirty = false;
    this.#openedEchoes = [];
    this.#summaryPending.clear();
    this.#settlements.clear();
    this.#settlementPending.clear();
    this.#settlementRevision = 0;
    this.#summaryRevision = 0;
    this.#shared = this.#complete = undefined;
    // A new generation re-baselines every client: no transition spans users.
  }
  clearListeners(): void {
    this.#listeners.clear();
    this.publications.clear();
  }
  summary(directory: string, value: ProjectSummary | null): void {
    this.capture("summaries", directory);
    this.#summaryPending.set(directory, value);
    this.#schedule();
  }
  /** The common, unscoped part of every socket view belongs to this owner. */
  shared(): InboxShared {
    if (this.#shared) return this.#shared;
    const maps = this.o.maps();
    const discoveryError = this.o.discoveryError();
    return this.#shared = freezeInbox(structuredClone({
      projects: [...maps.projects.values()].sort((a, b) =>
        a.directory.localeCompare(b.directory)
      ),
      pathTemplates: [...this.o.templates()],
      discovered: [...this.o.discovered()],
      summaries: inboxSnapshotRecord(maps.summaries),
      ...(discoveryError ? { discoveryError } : {}),
    }));
  }
  /** One immutable cut of the global Inbox fields. A socket holds only its
   * view envelope and leased rows in addition to this shared JSON segment. */
  socketSnapshot(value: InboxBaseline): readonly string[] {
    const { inbox, ...envelope } = value;
    const discovery = JSON.stringify([
      inbox.pathTemplates,
      inbox.discovered,
      inbox.discoveryError,
    ]);
    let wire = this.#wire;
    if (
      !wire || wire.generation !== value.generation ||
      wire.revision !== this.#revision ||
      wire.summaries !== this.#summaryRevision || wire.discovery !== discovery
    ) {
      const { projects, pathTemplates, discovered, discoveryError, summaries } =
        inbox;
      wire = this.#wire = Object.freeze({
        generation: value.generation,
        revision: this.#revision,
        summaries: this.#summaryRevision,
        discovery,
        fields: Object.freeze({
          projects: JSON.stringify(projects),
          pathTemplates: JSON.stringify(pathTemplates),
          discovered: JSON.stringify(discovered),
          discoveryError: JSON.stringify(discoveryError),
          summaries: JSON.stringify(summaries),
        }),
      });
    }
    const segments = [
      JSON.stringify({ t: "inbox.snapshot", ...envelope }).slice(0, -1),
      ',"inbox":{',
    ];
    // Use the projection's order and omit undefined fields exactly as on the
    // ordinary snapshot path. Shared values need not be serialized per socket.
    for (const name of Object.keys(inbox) as (keyof InboxSnapshot)[]) {
      const value = wire.fields[name] ?? JSON.stringify(inbox[name]);
      if (value === undefined) continue;
      if (segments.length > 2) segments.push(",");
      segments.push(`${JSON.stringify(name)}:`, value);
    }
    segments.push("}}");
    return Object.freeze(segments);
  }
  async baseline(signal?: AbortSignal): Promise<InboxBaseline> {
    signal?.throwIfAborted();
    if (this.o.closed()) throw new DOMException("Inbox closed", "AbortError");
    this.o.identity();
    this.flush();
    if (this.#complete) return this.#complete;
    const work = this.#building ??= this.#assemble().finally(() => {
      this.#building = undefined;
    });
    return await awaitInbox(work, signal);
  }
  async #assemble(): Promise<InboxBaseline> {
    // Copy in bounded turns and replay only keys changed during that copy.
    // Ongoing mark traffic does not require a quiet serving isolate. Only a
    // generation replacement or bounded-capture overflow restarts assembly.
    for (;;) {
      if (this.o.closed()) throw new DOMException("Inbox closed", "AbortError");
      this.o.identity();
      this.flush();
      const generation = this.#generation;
      const assembly: InboxAssembly = { dirty: new Map(), overflow: false };
      this.#assemblies.add(assembly);
      const maps: InboxMaps = {
        entities: new Map(),

        summaries: new Map(),
        projects: new Map(),
        tasks: new Map(),
        seen: new Map(),
        finishes: new Map(),
      };
      try {
        let copied = 0;
        const copy = async <T>(
          source: Map<string, T>,
          target: Map<string, T>,
        ) => {
          for (const [id, value] of source) {
            if (assembly.overflow) return;
            target.set(id, structuredClone(value));
            const snapshotRows = this.o.snapshotRows();
            if (snapshotRows && ++copied % snapshotRows === 0) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              if (this.o.closed()) {
                throw new DOMException("Inbox closed", "AbortError");
              }
            }
          }
        };
        const source = this.o.maps();
        await copy(source.projects, maps.projects);
        await copy(source.tasks, maps.tasks);
        await copy(source.seen, maps.seen);
        await copy(source.finishes, maps.finishes);

        await copy(source.entities, maps.entities);
        await copy(source.summaries, maps.summaries);
        this.flush();
        if (assembly.overflow || generation !== this.#generation) continue;
        const current = this.o.maps();
        for (const { kind, id } of assembly.dirty.values()) {
          const target = maps[kind] as Map<
            string,
            | ProjectRecord
            | TaskRecord
            | ProjectSummary
            | EntityState
            | number
          >;
          const value = current[kind].get(id);
          if (value === undefined) target.delete(id);
          else target.set(id, structuredClone(value));
        }
        const inbox: InboxSnapshot = {
          projects: [...maps.projects.values()].sort((a, b) =>
            a.directory.localeCompare(b.directory)
          ),
          tasks: [...maps.tasks.values()].sort((a, b) =>
            a.order - b.order || a.id.localeCompare(b.id)
          ),
          seen: inboxSnapshotRecord(maps.seen),
          finishes: inboxSnapshotRecord(maps.finishes),

          entities: inboxSnapshotRecord(maps.entities),
          pathTemplates: [...this.o.templates()],
          discovered: [...this.o.discovered()],
          summaries: inboxSnapshotRecord(maps.summaries),
          ...(this.o.discoveryError()
            ? { discoveryError: this.o.discoveryError() }
            : {}),
        };
        return this.#complete = freezeInbox({
          generation,
          revision: this.#revision,
          summaryRevision: this.#summaryRevision,
          taskRevision: this.taskRevision,
          entityRevision: this.entityRevision,
          inbox,
        });
      } finally {
        this.#assemblies.delete(assembly);
      }
    }
  }
  capture(kind: keyof InboxMaps, id: string): void {
    this.#complete = undefined;
    if (kind === "projects" || kind === "summaries") this.#shared = undefined;
    const key = JSON.stringify([kind, id]);
    for (const assembly of this.#assemblies) {
      if (assembly.overflow || assembly.dirty.has(key)) continue;
      const limit = this.o.snapshotPending() ?? this.o.snapshotRows();
      if (limit !== undefined && assembly.dirty.size >= limit) {
        assembly.overflow = true;
        assembly.dirty.clear();
      } else assembly.dirty.set(key, { kind, id });
    }
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  queue(
    key: string,
    op: InboxOp,
    scope: Omit<InboxPublication, "value"> = {},
  ): void {
    this.#complete = undefined;
    if (key === "templates" || key === "discovery") this.#shared = undefined;
    this.#pending.set(key, { value: op, ...scope });
    this.#schedule();
  }
  entity(change: EntityChange): void {
    this.#complete = undefined;
    this.#entityPending.set(change.key, change);
    this.#schedule();
  }
  listingChanged(): void {
    this.#listingDirty = true;
    this.#schedule();
  }
  opened(echo: OpenedEcho): void {
    this.#openedEchoes.push(echo);
    this.#schedule();
  }
  #schedule(): void {
    if (this.#scheduled || this.o.closed()) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.o.closed()) return;
      this.flush();
    });
  }
  flush(): void {
    if (this.#summaryPending.size && !this.o.closed()) {
      const summaries: ProjectSummary[] = [], remove: string[] = [];
      for (const [directory, summary] of this.#summaryPending) {
        if (summary) summaries.push(summary);
        else remove.push(directory);
      }
      this.#summaryPending.clear();
      const from = this.#summaryRevision;
      this.#summaryRevision += summaries.length + remove.length;
      const frame: ServerFrame = {
        t: "inbox.summaries",
        generation: this.#generation,
        from,
        revision: this.#summaryRevision,
        summaries,
        ...(remove.length ? { remove } : {}),
      };
      this.#publish(frame);
    }
    if (this.o.closed()) return;
    if (
      !this.#pending.size && !this.#entityPending.size && !this.#listingDirty
    ) {
      this.#flushSettlements();
      this.#flushOpened();
      return;
    }
    this.#listingDirty = false;
    const changes = [...this.#pending.values()],
      bulkOps = changes.map((change) => change.value);
    this.#pending.clear();
    const entityChanges = [...this.#entityPending.values()];
    this.#entityPending.clear();
    if (bulkOps.length) {
      const from = this.#revision;
      this.#revision += bulkOps.length;
      const frame: ServerFrame = {
        t: "inbox.patch",
        generation: this.#generation,
        from,
        revision: this.#revision,
        taskRevision: this.taskRevision,
        ops: bulkOps,
      };
      this.#publish(frame);
    }
    if (entityChanges.length) {
      const entities: Record<string, EntityState> = {};
      const remove: string[] = [];
      for (const change of entityChanges) {
        if (change.kind === "upsert") entities[change.key] = change.value;
        else remove.push(change.key);
      }
      const frame: ServerFrame = {
        t: "inbox.entities",
        generation: this.#generation,
        entityRevision: this.entityRevision,
        ...(Object.keys(entities).length ? { entities } : {}),
        ...(remove.length ? { remove } : {}),
        live: true,
      };
      this.#publish(frame);
    }
    const batch: InboxFlushBatch = {
      publications: changes,
      entities: entityChanges,
      entityRevision: this.entityRevision,
    };
    for (const listener of this.publications) listener(batch);
    this.#flushSettlements();
    this.#flushOpened();
  }
  #publish(frame: ServerFrame): void {
    if (!this.#listeners.size) return;
    const shared = freezeInbox(structuredClone(frame));
    for (const listener of this.#listeners) listener(shared);
  }
  #flushOpened(): void {
    const echoes = this.#openedEchoes;
    if (!echoes.length || this.o.closed()) return;
    this.#openedEchoes = [];
    this.#publish({ t: "inbox.opened", generation: this.#generation, echoes });
  }
  #flushSettlements(): void {
    if (!this.#settlementPending.size || this.o.closed()) return;
    const frame: ServerFrame = {
      t: "inbox.settlement",
      generation: this.#generation,
      revision: ++this.#settlementRevision,
      values: [...this.#settlementPending].map(([sessionID, value]) => ({
        sessionID,
        value,
      })),
    };
    this.#settlementPending.clear();
    this.#publish(frame);
  }
}
