// SPDX-License-Identifier: LGPL-3.0-only
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  type HydrationCheckParams,
  type HydrationCheckResult,
  type HydrationPage,
  HydrationParamsError,
  type HydrationRow,
  type HydrationScope,
  hydrationScopeKey,
  type HydrationScopeResult,
} from "@otk/protocol";
import { InboxHydrationIndex } from "./inbox-hydration-index.ts";

export type HydrationRecordKey = { kind: HydrationRow["kind"]; id: string };
type WithoutHash<T> = T extends HydrationRow ? Omit<T, "hash"> : never;
type RowPayload = WithoutHash<HydrationRow>;

export type HydrationRecord = RowPayload & {
  /** One entry per group, with the exact source ordering in lexical form. */
  memberships: { group: string; orderKey: string }[];
  /** Source task id; read only for a session's recent membership. */
  referencedTask?: string;
};

export type HydrationAuthority = "current" | "unconfirmed" | "gone";
/** Run a step in a later turn; return a cancellation function. */
export type HydrationRebuildSchedule = (step: () => void) => () => void;
export interface InboxHydrationPorts {
  /** Lazy walk of stable owner maps, including any referenced tasks. */
  rows(): IterableIterator<HydrationRecordKey>;
  /** Use the latest committed projection; publish changed keys with the cut. */
  record(key: HydrationRecordKey): HydrationRecord | undefined;
  /** Local owner presence/readiness, after any pinned native proof. */
  authority(scope: HydrationScope): HydrationAuthority;
  /** First demand starts a native walk and pins its proof for this reply. */
  demand?(scope: HydrationScope): (() => boolean) | undefined;
  cut(): HydrationPage["asOf"];
  schedule: HydrationRebuildSchedule;
  sliceRows: number;
}

/** Requests with different bounds share the same derived membership. */
export function hydrationGroupKey(
  scope:
    | HydrationScope
    | { kind: "recentSessions" | "tasksPage"; project: string },
): string {
  switch (scope.kind) {
    case "tasksPage":
      return hydrationScopeKey({
        kind: "projectTasks",
        project: scope.project,
      });
    case "recentSessions":
      return JSON.stringify([scope.kind, scope.project]);
    default:
      return hydrationScopeKey(scope);
  }
}

interface IndexedRow {
  hash: string;
  links: Map<string, Link>;
}

interface Group {
  index: InboxHydrationIndex;
  links: Map<string, Link>;
  references: Map<string, number>;
}

interface Link {
  key: HydrationRecordKey;
  group: Group;
  orderKey: string;
  ordered: string;
  hash: string;
  task?: string;
}

interface Probe {
  scope: HydrationScope;
  validator?: string;
  after?: string;
  covered?: () => boolean;
}

interface Range {
  group?: Group;
  offset: number;
  count: number;
  validator: string;
  nextCursor?: string;
}

type Selection =
  | { kind: "unconfirmed" | "gone" }
  | { kind: "range"; range: Range };

const EMPTY_FINGERPRINT = new InboxHydrationIndex().fingerprint(0, 0);

function sourceKey(key: HydrationRecordKey): string {
  return JSON.stringify([key.kind, key.id]);
}

/** Preserve lexical order even for prefix keys or keys containing NUL. */
function indexKey(orderKey: string, key: HydrationRecordKey): string {
  return orderKey.replaceAll("\u0000", "\u0000\u0001") + "\u0000\u0000" +
    sourceKey(key);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalObject(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object).sort().map((k) => [k, object[k]]),
  );
}

function wireProjection(record: HydrationRecord): string {
  const { kind, id, instance, updatedAt, value } = record;
  return JSON.stringify(
    { kind, id, instance, updatedAt, value },
    canonicalObject,
  );
}

/** Pin the wire value, not mutable objects borrowed from the live sources. */
function wireRow(text: string, hash: string): HydrationRow {
  return { ...(JSON.parse(text) as RowPayload), hash };
}

/** A keyed read of the same record projection as the scope validator. */
export function hydrationWireRow(record: HydrationRecord): HydrationRow {
  const text = wireProjection(record);
  return wireRow(text, sha256(text));
}

function cursor(project: string, orderKey: string, id: string): string {
  return Buffer.from(JSON.stringify([1, project, orderKey, id])).toString(
    "base64url",
  );
}

function parseCursor(project: string, encoded: string): string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new HydrationParamsError("Malformed hydration cursor");
  }
  if (
    !Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 ||
    decoded[1] !== project || typeof decoded[2] !== "string" ||
    typeof decoded[3] !== "string" ||
    cursor(project, decoded[2], decoded[3]) !== encoded
  ) {
    throw new HydrationParamsError("Invalid hydration cursor for project");
  }
  return indexKey(decoded[2], { kind: "task", id: decoded[3] });
}

function compareProbe(probe: HydrationCheckParams["scopes"][number]): Probe {
  const { scope } = probe;
  return scope.kind === "tasksPage" && scope.cursor !== undefined
    ? { ...probe, after: parseCursor(scope.project, scope.cursor) }
    : probe;
}

function captureCut(cut: HydrationPage["asOf"]): HydrationPage["asOf"] {
  return {
    inbox: { ...cut.inbox },
    indexRevision: cut.indexRevision,
    summary: cut.summary,
  };
}

function includesCut(
  current: HydrationPage["asOf"],
  initial: HydrationPage["asOf"],
): boolean {
  return current.inbox.generation === initial.inbox.generation &&
    current.inbox.revision >= initial.inbox.revision &&
    current.indexRevision >= initial.indexRevision &&
    current.summary >= initial.summary;
}

/** Derived membership and hashes only. All row projections belong to Inbox. */
export class InboxHydration {
  #rows = new Map<string, IndexedRow>();
  #groups = new Map<string, Group>();
  #dependents = new Map<string, Set<Link>>();
  #fanout = new Map<string, IterableIterator<Link>>();
  #dirty = new Map<string, HydrationRecordKey>();
  #rebuild?: IterableIterator<HydrationRecordKey>;
  #ready = false;
  #closed = false;
  #generation = 0;
  #cancelWork?: () => void;
  #cancelReads = new Set<() => void>();

  constructor(private readonly ports: InboxHydrationPorts) {
    if (!Number.isSafeInteger(ports.sliceRows) || ports.sliceRows < 1) {
      throw new RangeError("Expected positive hydration sliceRows");
    }
  }

  /** Call after publishing a source change, including membership-only changes. */
  changed(key: HydrationRecordKey): void {
    if (this.#closed || (!this.#ready && !this.#rebuild)) return;
    this.#replace(key);
    this.#scheduleWork();
  }

  /** Live publications only mark keys; projection and hashing run later. */
  enqueue(key: HydrationRecordKey): void {
    if (this.#closed || (!this.#ready && !this.#rebuild)) return;
    this.#dirty.set(sourceKey(key), key);
    this.#scheduleWork();
  }

  /** Discard the derived state on an owner/user epoch replacement. */
  reset(): void {
    this.#generation++;
    this.#cancelWork?.();
    this.#cancelWork = undefined;
    for (const cancel of this.#cancelReads) cancel();
    this.#rebuild?.return?.();
    this.#rebuild = undefined;
    this.#ready = false;
    this.#rows.clear();
    this.#groups.clear();
    this.#dependents.clear();
    this.#fanout.clear();
    this.#dirty.clear();
  }

  close(): void {
    this.#closed = true;
    this.reset();
  }

  async check(
    params: HydrationCheckParams,
    signal?: AbortSignal,
    { cut = this.ports.cut, defer = false }: {
      cut?: InboxHydrationPorts["cut"];
      defer?: boolean;
    } = {},
  ): Promise<HydrationCheckResult> {
    signal?.throwIfAborted();
    const probes = params.scopes.map(compareProbe);
    // Pin proof at demand; a first probe cannot wait for a metadata page
    // queued behind the probe's own background permit.
    for (const probe of probes) {
      probe.covered = this.ports.demand?.(probe.scope);
    }
    const generation = this.#generation;
    if (defer && !this.#closed) await this.#nextTurn(signal);
    signal?.throwIfAborted();
    if (this.#closed || this.#generation !== generation) {
      return {
        results: probes.map(({ scope }) => ({ scope, kind: "unconfirmed" })),
      };
    }
    // Pin the publication cuts with the initial selections, not after the
    // bounded row capture has yielded to newer publications.
    const initial = captureCut(cut());
    const selections = probes.map((probe) => this.#select(probe));
    const pages = new Map<number, HydrationRow[]>();
    const budget = { remaining: this.ports.sliceRows };
    for (const [i, selection] of selections.entries()) {
      if (selection.kind !== "range") continue;
      const { range } = selection;
      const probe = probes[i];
      if (probe.validator === range.validator) continue;
      const rows = await this.#capture(
        probe,
        range.validator,
        generation,
        budget,
        signal,
      );
      if (rows) pages.set(i, rows);
      if (this.#generation !== generation) break;
    }
    signal?.throwIfAborted();
    const valid = this.#generation === generation &&
      includesCut(cut(), initial);
    return {
      results: probes.map((probe, i): HydrationScopeResult => {
        const { scope } = probe;
        if (!valid) return { scope, kind: "unconfirmed" };
        const current = this.#select(probe);
        const started = selections[i];
        if (current.kind === "gone" && started.kind === "gone") {
          return { scope, kind: "gone" };
        }
        if (
          started.kind !== "range" || current.kind !== "range" ||
          started.range.validator !== current.range.validator
        ) return { scope, kind: "unconfirmed" };
        const { validator, nextCursor } = started.range;
        if (probe.validator === validator) return { scope, kind: "unchanged" };
        const rows = pages.get(i);
        if (!rows) return { scope, kind: "unconfirmed" };
        const fields = { validator, asOf: initial, rows };
        const page: HydrationPage = scope.kind === "tasksPage"
          ? {
            ...fields,
            scope,
            ...(nextCursor === undefined ? {} : { nextCursor }),
          }
          : { ...fields, scope };
        return { scope, kind: "changed", page };
      }),
    };
  }

  #select(probe: Probe): Selection {
    if (this.#closed) return { kind: "unconfirmed" };
    const { scope, after } = probe;
    if (probe.covered && !probe.covered()) return { kind: "unconfirmed" };
    const authority = this.ports.authority(scope);
    if (authority === "unconfirmed" || authority === "gone" && !probe.covered) {
      return { kind: authority };
    }
    if (!this.#ready) {
      if (!this.#rebuild) {
        this.#rebuild = this.ports.rows();
        this.#scheduleWork();
      }
      return { kind: "unconfirmed" };
    }
    if (this.#dirty.size) return { kind: "unconfirmed" };
    if (authority === "gone") return { kind: "gone" };
    const group = this.#groups.get(hydrationGroupKey(scope));
    if (group && this.#hasPendingReferences(group)) {
      return { kind: "unconfirmed" };
    }
    const index = group?.index;
    const offset = after === undefined ? 0 : index?.rank(after) ?? 0;
    const available = (index?.size ?? 0) - offset;
    const count = scope.kind === "tasksPage"
      ? Math.min(available, scope.size)
      : scope.kind === "recentSessions"
      ? Math.min(available, scope.n)
      : available;
    let nextCursor: string | undefined;
    if (scope.kind === "tasksPage" && group && available > count) {
      const last = group.index.keys(offset + count - 1, 1).next();
      if (!last.done) {
        const link = group.links.get(last.value)!;
        nextCursor = cursor(scope.project, link.orderKey, link.key.id);
      }
    }
    const validator = sha256(JSON.stringify([
      "inbox-hydration-page-v1",
      hydrationScopeKey(scope),
      count,
      nextCursor,
      index?.fingerprint(offset, count) ?? EMPTY_FINGERPRINT,
    ]));
    return {
      kind: "range",
      range: { group, offset, count, validator, nextCursor },
    };
  }

  #hasPendingReferences(group: Group): boolean {
    // A changed task can cover arbitrarily many groups. Query the smaller
    // side of the pending-task/derived-dependency intersection rather than
    // walking those groups or sessions synchronously at publication time.
    if (group.references.size < this.#fanout.size) {
      for (const task of group.references.keys()) {
        if (this.#fanout.has(task)) return true;
      }
    } else {
      for (const task of this.#fanout.keys()) {
        if (group.references.has(task)) return true;
      }
    }
    return false;
  }

  #captureRow(key: HydrationRecordKey): HydrationRow | undefined {
    const record = this.ports.record(key);
    const indexed = this.#rows.get(sourceKey(key));
    if (!record || !indexed) return;
    const text = wireProjection(record);
    const hash = sha256(text);
    if (hash !== indexed.hash) return;
    return wireRow(text, hash);
  }

  async #capture(
    probe: Probe,
    validator: string,
    generation: number,
    budget: { remaining: number },
    signal?: AbortSignal,
  ): Promise<HydrationRow[] | undefined> {
    const rows: HydrationRow[] = [];
    const tasks = new Set<string>();
    const referenced = tasks.values();
    const first = this.#select(probe);
    if (first.kind !== "range" || first.range.validator !== validator) return;
    let range = first.range;
    let position = 0;
    while (true) {
      signal?.throwIfAborted();
      if (generation !== this.#generation) return;
      let task: string | undefined;
      if (position === range.count) {
        const next = referenced.next();
        if (next.done) return rows;
        task = next.value;
      }
      if (budget.remaining === 0) {
        await this.#nextTurn(signal);
        signal?.throwIfAborted();
        if (generation !== this.#generation) return;
        const next = this.#select(probe);
        if (next.kind !== "range" || next.range.validator !== validator) return;
        range = next.range;
        budget.remaining = this.ports.sliceRows;
      }
      if (task !== undefined) {
        budget.remaining--;
        const row = this.#captureRow({ kind: "task", id: task });
        if (!row) return;
        rows.push(row);
        continue;
      }
      const group = range.group!;
      const count = Math.min(budget.remaining, range.count - position);
      // Never keep an AVL iterator across turns: live updates can rotate it.
      for (const ordered of group.index.keys(range.offset + position, count)) {
        const link = group.links.get(ordered)!;
        const row = this.#captureRow(link.key);
        if (!row) return;
        rows.push(row);
        if (
          link.task !== undefined && this.#taskHash(link.task) !== undefined
        ) {
          tasks.add(link.task);
        }
        budget.remaining--;
        position++;
      }
    }
  }

  #nextTurn(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const release = () => {
        this.#cancelReads.delete(cancel);
        signal?.removeEventListener("abort", abort);
      };
      const resume = () => {
        release();
        resolve();
      };
      const stop = this.ports.schedule(resume);
      const cancel = () => {
        stop();
        resume();
      };
      const abort = () => {
        stop();
        release();
        reject(signal?.reason);
      };
      this.#cancelReads.add(cancel);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  #taskHash(task: string): string | undefined {
    return this.#rows.get(sourceKey({ kind: "task", id: task }))?.hash;
  }

  #write(link: Link): void {
    const hash = link.task === undefined ? link.hash : sha256(JSON.stringify([
      "recent-session",
      link.hash,
      this.#taskHash(link.task),
    ]));
    link.group.index.set(link.ordered, hash);
  }

  #remove(groupKey: string, link: Link): void {
    const { group, ordered, task } = link;
    group.index.delete(ordered);
    group.links.delete(ordered);
    if (group.links.size === 0) this.#groups.delete(groupKey);
    if (task === undefined) return;
    const count = group.references.get(task)!;
    if (count === 1) group.references.delete(task);
    else group.references.set(task, count - 1);
    const dependents = this.#dependents.get(task)!;
    dependents.delete(link);
    if (dependents.size === 0) {
      this.#dependents.delete(task);
      this.#fanout.delete(task);
    }
  }

  #add(
    groupKey: string,
    key: HydrationRecordKey,
    orderKey: string,
    hash: string,
    task?: string,
  ): Link {
    let group = this.#groups.get(groupKey);
    if (!group) {
      group = {
        index: new InboxHydrationIndex(),
        links: new Map(),
        references: new Map(),
      };
      this.#groups.set(groupKey, group);
    }
    const ordered = indexKey(orderKey, key);
    const link = { group, key, orderKey, ordered, hash, task };
    group.links.set(ordered, link);
    if (task !== undefined) {
      group.references.set(task, (group.references.get(task) ?? 0) + 1);
      let dependents = this.#dependents.get(task);
      if (!dependents) this.#dependents.set(task, dependents = new Set());
      dependents.add(link);
    }
    this.#write(link);
    return link;
  }

  #replace({ kind, id }: HydrationRecordKey): void {
    const key = { kind, id };
    const source = sourceKey(key);
    const before = this.#rows.get(source);
    const record = this.ports.record(key);
    const links = new Map<string, Link>();
    const hash = record ? sha256(wireProjection(record)) : undefined;
    for (const membership of record?.memberships ?? []) {
      const { group, orderKey } = membership;
      const task = record?.kind === "session" &&
          group.startsWith('["recentSessions",')
        ? record.referencedTask
        : undefined;
      const previous = before?.links.get(group);
      if (
        previous && previous.orderKey === orderKey && previous.task === task
      ) {
        if (previous.hash !== hash) {
          previous.hash = hash!;
          this.#write(previous);
        }
        links.set(group, previous);
      } else {
        if (previous) this.#remove(group, previous);
        links.set(group, this.#add(group, key, orderKey, hash!, task));
      }
    }
    for (const [group, link] of before?.links ?? []) {
      if (!links.has(group)) this.#remove(group, link);
    }
    if (hash === undefined) this.#rows.delete(source);
    else this.#rows.set(source, { hash, links });
    if (kind === "task" && before?.hash !== hash) {
      const dependents = this.#dependents.get(id);
      if (dependents) this.#fanout.set(id, dependents.values());
    }
  }

  #scheduleWork(): void {
    if (
      this.#cancelWork ||
      (!this.#rebuild && !this.#dirty.size && !this.#fanout.size)
    ) return;
    const generation = this.#generation;
    this.#cancelWork = this.ports.schedule(() => {
      if (generation !== this.#generation) return;
      this.#cancelWork = undefined;
      this.#workSlice();
      this.#scheduleWork();
    });
  }

  #workSlice(): void {
    for (let remaining = this.ports.sliceRows; remaining > 0; remaining--) {
      if (this.#rebuild) {
        const row = this.#rebuild.next();
        if (row.done) {
          this.#rebuild = undefined;
          this.#ready = true;
        } else {
          this.#dirty.delete(sourceKey(row.value));
          this.#replace(row.value);
        }
        continue;
      }
      const dirty = this.#dirty.entries().next();
      if (!dirty.done) {
        const [source, key] = dirty.value;
        this.#dirty.delete(source);
        this.#replace(key);
        continue;
      }
      const job = this.#fanout.entries().next();
      if (job.done) return;
      const [task, iterator] = job.value;
      const link = iterator.next();
      this.#fanout.delete(task);
      if (!link.done) {
        this.#write(link.value);
        this.#fanout.set(task, iterator);
      }
    }
  }
}
