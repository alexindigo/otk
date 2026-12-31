// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityCounts, SessionEvidence } from "@otk/protocol";

export type LiveWork = NonNullable<SessionEvidence["liveWork"]>;
export type LiveWorkItem = LiveWork[number];
export const emptyLiveWork: LiveWork = [];
export interface DescendantInputs {
  activeWork: number;
  pendingInputs: number;
}
const emptyInputs: DescendantInputs = { activeWork: 0, pendingInputs: 0 };

interface Activity {
  counts: EntityCounts & DescendantInputs;
  helpers: LiveWork;
  /** Observed rows that reach this ID, even if the ID itself has no state. */
  members: Set<string>;
}

function liveWorkOrder(a: LiveWorkItem, b: LiveWorkItem): number {
  return (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id);
}

interface WorkChange {
  before?: LiveWorkItem;
  after?: LiveWorkItem;
}

function workPosition(items: LiveWork, item: LiveWorkItem): number {
  let low = 0, high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (liveWorkOrder(items[middle], item) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** An ordinary helper edit locates its item by rank and copies only the
 * immutable output array; it never reinterprets the other helpers. */
function spliceWork(items: LiveWork, { before, after }: WorkChange): LiveWork {
  const next = items.slice();
  if (before) {
    let i = workPosition(next, before);
    while (i < next.length && liveWorkOrder(next[i], before) === 0) {
      if (next[i] === before) {
        if (after && liveWorkOrder(before, after) === 0) {
          next[i] = after;
          return next;
        }
        next.splice(i, 1);
        break;
      }
      i++;
    }
  }
  if (after) next.splice(workPosition(next, after), 0, after);
  return next.length ? next : emptyLiveWork;
}

function mergeWork(
  before: LiveWork,
  changes: ReadonlyMap<string, WorkChange>,
): LiveWork {
  if (changes.size === 1) {
    return spliceWork(before, changes.values().next().value!);
  }
  const added = [...changes.values()].map(({ after }) => after)
    .filter((item) => item !== undefined)
    .sort(liveWorkOrder);
  const next: LiveWorkItem[] = [];
  let i = 0;
  for (const item of before) {
    if (changes.has(item.id)) continue;
    while (i < added.length && liveWorkOrder(added[i], item) < 0) {
      next.push(added[i++]);
    }
    next.push(item);
  }
  for (; i < added.length; i++) next.push(added[i]);
  return next.length ? next : emptyLiveWork;
}

export function equalCounts(a: EntityCounts, b: EntityCounts): boolean {
  return a.working === b.working && a.blocked === b.blocked &&
    a.finished === b.finished && a.unseen === b.unseen;
}

function sameHelper(a?: LiveWorkItem, b?: LiveWorkItem): boolean {
  return a?.state === b?.state && a?.title === b?.title &&
    a?.startedAt === b?.startedAt;
}

/** Incremental descendant evidence. Native ancestry remains the source of
 * paths; the reverse keys let a moved edge revisit only its observed users. */
export class AncestorActivity {
  #parents = new Map<string, string>();
  #path = new Map<string, ReadonlySet<string>>();
  #helpers = new Map<string, LiveWorkItem>();
  #inputs = new Map<string, DescendantInputs>();
  #ancestors = new Map<string, Activity>();

  constructor(
    readonly ancestors: (id: string) => readonly string[],
    readonly own: (id: string) => EntityCounts | undefined,
    private readonly emptyCounts: Readonly<EntityCounts>,
  ) {}

  clear(): void {
    this.#parents.clear();
    this.#path.clear();
    this.#helpers.clear();
    this.#inputs.clear();
    this.#ancestors.clear();
  }

  counts(id: string): EntityCounts & DescendantInputs {
    return {
      ...emptyInputs,
      ...(this.#ancestors.get(id)?.counts ?? this.emptyCounts),
    };
  }

  helpers(id: string): LiveWork {
    return this.#ancestors.get(id)?.helpers ?? emptyLiveWork;
  }

  update(
    id: string,
    parent: string | undefined,
    before: EntityCounts,
    after: EntityCounts | undefined,
    helper?: LiveWorkItem,
    inputs: DescendantInputs = emptyInputs,
  ): ReadonlySet<string> {
    const dirty = new Set<string>();
    const work = new Map<string, Map<string, WorkChange>>();
    const oldHelper = this.#helpers.get(id);
    const oldInputs = this.#inputs.get(id) ?? emptyInputs;
    if (after) this.#inputs.set(id, inputs);
    else this.#inputs.delete(id);
    if (sameHelper(oldHelper, helper)) helper = oldHelper;
    if (helper) this.#helpers.set(id, helper);
    else this.#helpers.delete(id);

    if (this.#parents.get(id) !== parent) {
      if (parent) this.#parents.set(id, parent);
      else this.#parents.delete(id);
      // Capturing the IDs also protects traversal when an edge closes a cycle.
      for (const member of [...(this.#ancestors.get(id)?.members ?? [])]) {
        const counts = this.own(member)!;
        const item = this.#helpers.get(member);
        const facts = this.#inputs.get(member) ?? emptyInputs;
        this.#apply(
          member,
          counts,
          counts,
          item,
          item,
          facts,
          facts,
          dirty,
          work,
        );
      }
    }
    this.#apply(
      id,
      before,
      after,
      oldHelper,
      helper,
      oldInputs,
      inputs,
      dirty,
      work,
    );
    for (const [ancestor, changes] of work) {
      const target = this.#ancestors.get(ancestor);
      if (target) target.helpers = mergeWork(target.helpers, changes);
    }
    return dirty;
  }

  #apply(
    id: string,
    before: EntityCounts,
    after: EntityCounts | undefined,
    oldHelper: LiveWorkItem | undefined,
    newHelper: LiveWorkItem | undefined,
    oldInputs: DescendantInputs,
    newInputs: DescendantInputs,
    dirty: Set<string>,
    work: Map<string, Map<string, WorkChange>>,
  ): void {
    const previous = this.#path.get(id);
    const path = after ? new Set(this.ancestors(id)) : undefined;
    path?.delete(id);
    if (path?.size) this.#path.set(id, path);
    else this.#path.delete(id);

    for (const ancestor of new Set([...(previous ?? []), ...(path ?? [])])) {
      const was = previous?.has(ancestor) === true;
      const is = path?.has(ancestor) === true;
      let target = this.#ancestors.get(ancestor);
      if (!target) {
        target = {
          counts: { ...this.emptyCounts, ...emptyInputs },
          helpers: emptyLiveWork,
          members: new Set(),
        };
        this.#ancestors.set(ancestor, target);
      }
      if (!was) target.members.add(id);
      if (!is) target.members.delete(id);
      const a = was ? before : this.emptyCounts;
      const b = is ? after! : this.emptyCounts;
      if (!equalCounts(a, b)) {
        target.counts.blocked += b.blocked - a.blocked;
        target.counts.working += b.working - a.working;
        target.counts.finished += b.finished - a.finished;
        target.counts.unseen += b.unseen - a.unseen;
        dirty.add(ancestor);
      }
      const oldFacts = was ? oldInputs : emptyInputs;
      const newFacts = is ? newInputs : emptyInputs;
      if (
        oldFacts.activeWork !== newFacts.activeWork ||
        oldFacts.pendingInputs !== newFacts.pendingInputs
      ) {
        target.counts.activeWork += newFacts.activeWork - oldFacts.activeWork;
        target.counts.pendingInputs += newFacts.pendingInputs -
          oldFacts.pendingInputs;
        dirty.add(ancestor);
      }
      const previousHelper = was ? oldHelper : undefined;
      const nextHelper = is ? newHelper : undefined;
      if (previousHelper !== nextHelper) {
        const changes = work.get(ancestor) ?? new Map();
        changes.set(id, { before: previousHelper, after: nextHelper });
        work.set(ancestor, changes);
        dirty.add(ancestor);
      }
      if (!target.members.size) this.#ancestors.delete(ancestor);
    }
  }
}
