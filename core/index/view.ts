// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestIndexDelta,
  IndexEntry,
  IndexOp,
  ServerFrame,
  ViewLease,
} from "@otk/protocol";
import type { IndexStore } from "./store.ts";

/** Order index.patch operations so the selected session, its ancestors, and
 * the viewed project's active task sessions arrive in the first chunk ahead of
 * evictions from the previous project or unrelated rows. */
export function orderIndexPatchOps(
  ops: ReadonlyMap<string, IndexOp>,
  priorityIDs: Iterable<string>,
  retains: (id: string) => boolean,
): [string, IndexOp][] {
  const ordered: [string, IndexOp][] = [];
  const seen = new Set<string>();
  for (const id of priorityIDs) {
    if (seen.has(id)) continue;
    const op = ops.get(id);
    if (!op || !retains(id)) continue;
    seen.add(id);
    ordered.push([id, op]);
  }
  const evictions: [string, IndexOp][] = [];
  for (const [id, op] of ops) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!retains(id)) evictions.push([id, op]);
    else ordered.push([id, op]);
  }
  ordered.push(...evictions);
  return ordered;
}

/** Publication revisions belong to the recipient, not the global population. */
export class IndexView {
  #ids = new Set<string>();
  #rev = 0;
  #epoch = -1;
  #appliedRev = 0;
  #flight?: { epoch: number; rev: number; keys: string[] };
  #selected?: string;
  #pending = new Map<string, DigestIndexDelta | "remove" | undefined>();
  #replayedAdmissions = new Set<string>();
  #projections = new Map<string, string>();
  #stops: (() => void)[];
  #turnLease?: { id: string; release(): void };
  ids(): ReadonlySet<string> {
    return this.#ids;
  }
  constructor(
    readonly index: IndexStore,
    readonly view: () => ViewLease,
    readonly keys: (view: ViewLease) => readonly string[],
    /** `rows` names the identities a patch admits to or retires from this
     * lease; a snapshot replaces the whole lease and names none. */
    readonly send: (frame: ServerFrame, rows?: readonly string[]) => void,
    readonly project: (entry: IndexEntry, view: ViewLease) => IndexEntry = (
      entry,
    ) => entry,
  ) {
    this.#stops = [
      index.observe((entry, _previous, delta) => {
        const scope = view(),
          directory = scope.directory ??
            (scope.selected
              ? index.getMetadata(scope.selected)?.directory
              : undefined);
        if (
          entry.directory !== directory && !this.#ids.has(entry.id) &&
          entry.id !== scope.selected &&
          !scope.historyNeighbors?.includes(entry.id) &&
          !scope.references?.includes(entry.id) &&
          !scope.crumbs.includes(entry.id) && !scope.rows.includes(entry.id)
        ) return;
        if (delta && !this.#ids.has(entry.id)) return;
        if (delta && this.project(entry, scope).digest !== entry.digest) return;
        this.#pending.set(
          entry.id,
          this.#pending.has(entry.id) ? undefined : delta,
        );
      }),
      index.observeRemoval((id) => {
        if (this.#ids.has(id)) this.#pending.set(id, "remove");
      }),
    ];
  }
  /** The selected session's turn detail is leased; others stay at their owner. */
  #leaseTurns(): void {
    const id = this.view().selected;
    if (this.#turnLease?.id === id) return;
    this.#turnLease?.release();
    this.#turnLease = id
      ? { id, release: this.index.retainTurns(id) }
      : undefined;
  }
  close(): void {
    this.#turnLease?.release();
    this.#turnLease = undefined;
    for (const stop of this.#stops) stop();
    this.#pending.clear();
    this.#projections.clear();
    this.#replayedAdmissions.clear();
    this.#flight = undefined;
  }
  /** Only consumer acceptance advances credit; socket send is not delivery. */
  applied(epoch: number, rev: number): void {
    const flight = this.#flight;
    if (!flight || flight.epoch !== epoch || flight.rev !== rev) return;
    this.#appliedRev = rev;
    this.#flight = undefined;
    this.refresh();
  }
  #wanted(): { ids: Set<string>; priority: string[] } {
    const view = this.view();
    const viewKeys = this.keys(view);
    const priority: string[] = [];
    if (view.selected) {
      priority.push(view.selected);
      for (const parent of this.index.ancestors(view.selected)) {
        priority.push(parent);
      }
    }
    for (const id of view.crumbs) priority.push(id);
    for (const id of viewKeys) priority.push(id);
    for (const id of view.rows) priority.push(id);
    const ids = new Set([
      ...(view.selected ? [view.selected] : []),
      ...view.crumbs,
      ...viewKeys,
      ...view.rows,
    ]);
    for (const id of [...ids]) {
      for (const parent of this.index.ancestors(id)) ids.add(parent);
    }
    // Asking for a label neither opens the session nor expands its family.
    for (const id of view.historyNeighbors ?? []) ids.add(id);
    for (const id of view.references ?? []) ids.add(id);
    return { ids, priority };
  }
  #entry(id: string): IndexEntry | undefined {
    const entry = this.index.snapshotEntry(id);
    if (!entry) return;
    const { taskCreateMarker: _marker, ...value } = this.project(
      entry,
      this.view(),
    );
    this.#projections.set(id, this.#projectionKey(entry, value));
    if (id === this.view().selected) return value;
    return { ...value, digest: { ...value.digest, turns: {} } };
  }
  #projectionKey(entry: IndexEntry, projected: IndexEntry): string {
    // Foreign attention can acquire/retire a released request without any
    // native metadata write, including on a row already routed for a question.
    return JSON.stringify([
      projected.hierarchy,
      projected.attention === entry.attention ? null : projected.attention,
      projected.attention === entry.attention
        ? null
        : projected.activity?.permissions,
    ]);
  }
  snapshot(): void {
    this.#leaseTurns();
    this.index.flush();
    const entries = [...this.#wanted().ids].flatMap((id) =>
      this.#entry(id) ?? []
    );
    this.#ids = new Set(entries.map((entry) => entry.id));
    this.#selected = this.view().selected;
    this.#pending.clear();
    this.#epoch = this.view().epoch;
    this.#replayedAdmissions.clear();
    this.#flight = {
      epoch: this.#epoch,
      rev: this.#rev,
      keys: entries.map((entry) => entry.id),
    };
    this.send({
      t: "index.snapshot",
      rev: this.#rev,
      epoch: this.view().epoch,
      entries,
    });
  }
  refresh(frame?: ServerFrame): void {
    if (frame?.t === "index.snapshot") {
      this.snapshot();
      return;
    }
    this.#leaseTurns();
    const epoch = this.view().epoch;
    if (epoch !== this.#epoch) {
      // The old chunk may have been applied or dropped. Replay its keys from
      // current authority, including evictions, without resnapshotting the view.
      for (const id of this.#flight?.keys ?? []) {
        this.#pending.set(id, undefined);
        if (!this.#ids.has(id)) this.#replayedAdmissions.add(id);
        this.#ids.add(id);
      }
      this.#flight = undefined;
      this.#rev = this.#appliedRev;
      this.#epoch = epoch;
    }
    if (this.#flight) return;
    const { ids: wanted, priority } = this.#wanted(),
      ops = new Map<string, IndexOp>();
    // Derived hierarchy and foreign attention can change without a native row
    // write. Compare only the bounded lease.
    for (const id of wanted) {
      const entry = this.index.snapshotEntry(id);
      if (
        entry && this.#ids.has(id) &&
        this.#projections.get(id) !==
          this.#projectionKey(entry, this.project(entry, this.view()))
      ) {
        this.#pending.set(id, undefined);
      }
    }
    for (const id of this.#ids) {
      if (!wanted.has(id) || !this.index.snapshotEntry(id)) {
        ops.set(id, { op: "evict", id });
        this.#projections.delete(id);
      }
    }
    for (const [id, delta] of this.#pending) {
      if (!this.index.snapshotEntry(id)) {
        if (delta === "remove" && this.#ids.has(id)) {
          ops.set(id, { op: "remove", id });
        }
      } else if (wanted.has(id)) {
        if (delta && delta !== "remove" && this.#ids.has(id)) {
          ops.set(id, {
            op: "digest",
            ...delta,
            ...(id === this.view().selected
              ? {}
              : { turns: { upsert: {}, remove: [] } }),
          });
        } else {
          const entry = this.#entry(id);
          if (entry) ops.set(id, { op: "upsert", entry });
        }
      }
    }
    for (const id of wanted) {
      if (
        !this.#ids.has(id) ||
        this.#selected !== this.view().selected &&
          (id === this.#selected || id === this.view().selected)
      ) {
        const entry = this.#entry(id);
        if (entry) ops.set(id, { op: "upsert", entry });
      }
    }
    this.#selected = this.view().selected;
    if (!ops.size) {
      this.#pending.clear();
      return;
    }
    // One bounded chunk can be outstanding. Pending updates retain one value
    // per identity; repeated deltas become one authoritative upsert.
    const chunk: IndexOp[] = [];
    const keys: string[] = [], moved: string[] = [];
    for (const id of ops.keys()) {
      if (!this.#pending.has(id)) this.#pending.set(id, undefined);
    }
    let bytes = 0;
    // Classify from the authoritative lease, never by reducing wire operations.
    const retains = (id: string) =>
      wanted.has(id) && !!this.index.snapshotEntry(id);
    for (const [id, op] of orderIndexPatchOps(ops, priority, retains)) {
      const size = new TextEncoder().encode(JSON.stringify(op)).byteLength;
      if (chunk.length && (chunk.length >= 128 || bytes + size > 256 * 1024)) {
        break;
      }
      chunk.push(op);
      keys.push(id);
      bytes += size;
      this.#pending.delete(id);
      const leased = this.#ids.has(id);
      if (retains(id)) this.#ids.add(id);
      else this.#ids.delete(id);
      if (
        leased !== this.#ids.has(id) ||
        this.#replayedAdmissions.has(id) && this.#ids.has(id)
      ) moved.push(id);
      this.#replayedAdmissions.delete(id);
    }
    for (const [id] of this.#pending) {
      if (!wanted.has(id) && !this.#ids.has(id)) this.#pending.delete(id);
    }
    const from = this.#rev;
    this.#rev += chunk.length;
    this.#flight = {
      epoch,
      rev: this.#rev,
      keys,
    };
    this.send({
      t: "index.patch",
      from,
      rev: this.#rev,
      epoch: this.view().epoch,
      ops: chunk,
    }, moved);
  }
}
