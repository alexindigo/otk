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

export interface InboxPublication {
  value: InboxOp;
  directory?: string;
  sessionID?: string;
  taskID?: string;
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
export class InboxPublisher {
  #listeners = new Set<(frame: ServerFrame) => void>();
  readonly publications = new Set<
    (changes: readonly InboxPublication[]) => void
  >();
  #scheduled = false;
  #generation = crypto.randomUUID();
  #revision = 0;
  taskRevision = 0;
  entityRevision = 0;
  #pending = new Map<string, InboxPublication>();
  #openedEchoes: OpenedEcho[] = [];
  #summaryPending = new Map<string, ProjectSummary | null>();
  #summaryRevision = 0;
  #settlements = new Map<string, SessionSettlement>();
  #settlementPending = new Map<
    string,
    SessionSettlement | null
  >();
  #settlementRevision = 0;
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
    this.#generation = crypto.randomUUID();
    this.#revision = 0;
    this.taskRevision = 0;
    this.entityRevision = 0;
    this.#pending.clear();
    this.#openedEchoes = [];
    this.#summaryPending.clear();
    this.#settlements.clear();
    this.#settlementPending.clear();
    this.#settlementRevision = 0;
    this.#summaryRevision = 0;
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
  async baseline(signal?: AbortSignal): Promise<InboxBaseline> {
    // Copy in bounded turns and replay only keys changed during that copy.
    // Ongoing mark traffic does not require a quiet serving isolate. Only a
    // generation replacement or bounded-capture overflow restarts assembly.
    for (;;) {
      signal?.throwIfAborted();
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
              signal?.throwIfAborted();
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
          seen: Object.fromEntries(maps.seen),
          finishes: Object.fromEntries(maps.finishes),

          entities: Object.fromEntries(maps.entities),
          pathTemplates: [...this.o.templates()],
          discovered: [...this.o.discovered()],
          summaries: Object.fromEntries(maps.summaries),
          ...(this.o.discoveryError()
            ? { discoveryError: this.o.discoveryError() }
            : {}),
        };
        return {
          generation,
          revision: this.#revision,
          summaryRevision: this.#summaryRevision,
          taskRevision: this.taskRevision,
          entityRevision: this.entityRevision,
          inbox,
        };
      } finally {
        this.#assemblies.delete(assembly);
      }
    }
  }
  capture(kind: keyof InboxMaps, id: string): void {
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
    this.#pending.set(key, { value: op, ...scope });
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
      for (const listener of this.#listeners) listener(structuredClone(frame));
    }
    if (this.o.closed()) return;
    if (!this.#pending.size) {
      this.#flushSettlements();
      this.#flushOpened();
      return;
    }
    const changes = [...this.#pending.values()],
      ops = changes.map((change) => change.value);
    this.#pending.clear();
    const from = this.#revision;
    this.#revision += ops.length;
    const frame: ServerFrame = {
      t: "inbox.patch",
      generation: this.#generation,
      from,
      revision: this.#revision,
      taskRevision: this.taskRevision,
      entityRevision: this.entityRevision,
      ops,
    };
    for (const listener of this.#listeners) listener(structuredClone(frame));
    for (const listener of this.publications) listener(changes);
    this.#flushSettlements();
    this.#flushOpened();
  }
  #flushOpened(): void {
    const echoes = this.#openedEchoes;
    if (!echoes.length || this.o.closed()) return;
    this.#openedEchoes = [];
    for (const listener of this.#listeners) {
      listener({ t: "inbox.opened", generation: this.#generation, echoes });
    }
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
    for (const listener of this.#listeners) listener(structuredClone(frame));
  }
}
