// SPDX-License-Identifier: LGPL-3.0-only
import type {
  EntityState,
  HelperDisposition,
  TaskHelpers,
} from "@otk/protocol";

/** Only the facts that can change the published group or its order. */
export interface TaskHelperEvidence {
  readonly kind: HelperDisposition;
  readonly primary: number;
  readonly secondary: number;
}

export function taskHelperEvidence(
  before: TaskHelperEvidence | undefined,
  state: EntityState,
  timeCreated: number,
): TaskHelperEvidence | undefined {
  const kind = state.evidence?.helper;
  if (!kind) return;
  const active = kind === "running" || kind === "needsYou";
  const primary = active
    ? state.evidence?.run?.startedAt ?? Infinity
    : kind === "finished"
    ? -(state.terminal ?? 0)
    : 0;
  const secondary = active ? timeCreated : 0;
  return before?.kind === kind && before.primary === primary &&
      before.secondary === secondary
    ? before
    : { kind, primary, secondary };
}

interface RankedHelper {
  readonly id: string;
  readonly evidence: TaskHelperEvidence;
  /** Preserve the stable membership order even when localeCompare ties. */
  readonly joined: number;
}

type Groups = Record<HelperDisposition, RankedHelper[]>;
export type TaskHelperGroups = Readonly<
  Record<HelperDisposition, readonly { id: string }[]>
>;

function emptyGroups(): Groups {
  return { running: [], needsYou: [], finished: [], opened: [] };
}

function compareHelpers(a: RankedHelper, b: RankedHelper): number {
  return a.evidence.primary - b.evidence.primary ||
    a.evidence.secondary - b.evidence.secondary ||
    a.id.localeCompare(b.id) || a.joined - b.joined;
}

function mergeHelpers(
  ordered: RankedHelper[],
  removed: ReadonlySet<string>,
  added: RankedHelper[],
): RankedHelper[] {
  added.sort(compareHelpers);
  if (!ordered.length) return added;
  const next: RankedHelper[] = [];
  let i = 0;
  for (const helper of ordered) {
    if (removed.has(helper.id)) continue;
    while (i < added.length && compareHelpers(added[i], helper) < 0) {
      next.push(added[i++]);
    }
    next.push(helper);
  }
  for (; i < added.length; i++) next.push(added[i]);
  return next;
}

/** Owns one task's helper projection, not its session verdicts or tallies. */
export class TaskHelperRoster {
  #current = new Map<string, RankedHelper>();
  #before = new Map<string, RankedHelper | undefined>();
  #groups = emptyGroups();
  #result: TaskHelpers;

  constructor(
    private readonly empty: TaskHelpers,
    private readonly project: (groups: TaskHelperGroups) => TaskHelpers,
  ) {
    this.#result = empty;
  }

  update(
    id: string,
    evidence?: TaskHelperEvidence,
    joined?: number,
  ): boolean {
    const before = this.#current.get(id);
    if (evidence && joined !== undefined) {
      if (before?.evidence === evidence && before.joined === joined) {
        return false;
      }
      this.#current.set(id, { id, evidence, joined });
    } else if (!this.#current.delete(id)) return false;
    if (!this.#before.has(id)) this.#before.set(id, before);
    return true;
  }

  result(): TaskHelpers {
    if (!this.#before.size) return this.#result;
    if (!this.#current.size) {
      this.#before.clear();
      this.#groups = emptyGroups();
      return this.#result = this.empty;
    }
    const removed = new Set<string>();
    const added = emptyGroups();
    const changed = new Set<HelperDisposition>();
    for (const [id, before] of this.#before) {
      const after = this.#current.get(id);
      if (
        before && after && before.joined === after.joined &&
        before.evidence.kind === after.evidence.kind &&
        before.evidence.primary === after.evidence.primary &&
        before.evidence.secondary === after.evidence.secondary
      ) continue;
      if (before) {
        removed.add(id);
        changed.add(before.evidence.kind);
      }
      if (after) {
        added[after.evidence.kind].push(after);
        changed.add(after.evidence.kind);
      }
    }
    this.#before.clear();
    if (!changed.size) return this.#result;
    // Sort only packet deltas, then merge with the affected cached groups.
    // The complete public ID array is materialized once, never mutated.
    for (const kind of changed) {
      this.#groups[kind] = mergeHelpers(
        this.#groups[kind],
        removed,
        added[kind],
      );
    }
    return this.#result = this.project(this.#groups);
  }
}
