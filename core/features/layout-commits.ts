// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DisclosureLayoutField,
  type IntentIdentity,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type Preferences,
  randomID,
  SHELL_CHROME_FIELDS,
  type ShellLayout,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
  type ShellLayoutContinuity,
  type ShellLayoutField,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { Prefs, StoreWrite } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";

type PendingCommit = {
  fields: readonly ShellLayoutField[];
  request: ShellLayoutCommit["request"];
  continuity?: ShellLayoutContinuity;
};

type LayoutMarks = {
  order: number;
  fields: Partial<Record<ShellLayoutField, ShellLayoutCommit>>;
  continuity: ShellLayoutContinuity;
};

const emptyContinuity: ShellLayoutContinuity = {
  leftCollapsed: null,
  rightCollapsed: null,
  rightView: null,
};

const owners = new WeakMap<
  Prefs<Preferences>,
  LayoutMarks & {
    epoch: string;
    pending: WeakMap<StoreWrite, PendingCommit[]>;
  }
>();

function owner(prefs: Prefs<Preferences>, epoch?: string) {
  let state = owners.get(prefs);
  if (!state) {
    state = {
      epoch: epoch ?? randomID(),
      order: 0,
      fields: {},
      continuity: (prefs.readLayoutContinuity() as
        | ShellLayoutContinuity
        | undefined) ?? emptyContinuity,
      pending: new WeakMap(),
    };
    owners.set(prefs, state);
  } else if (epoch !== undefined && state.epoch !== epoch) {
    throw new Error("Cannot replace an active layout epoch");
  }
  return state;
}

export function initializeLayoutEpoch(
  prefs: Prefs<Preferences>,
  epoch: string,
): void {
  owner(prefs, epoch);
}

export function layoutCommits(prefs: Prefs<Preferences>): ShellLayoutCommits {
  const { epoch, fields, continuity } = owner(prefs);
  return { epoch, fields: { ...fields }, continuity: { ...continuity } };
}

/** Install the worker's marks before publishing the matching preference frame. */
export function installAcknowledgedLayout(
  prefs: Prefs<Preferences>,
  projection: ShellLayoutCommits,
): void {
  const state = owner(prefs);
  if (state.epoch !== projection.epoch) {
    throw new Error("Layout acknowledgement belongs to a different epoch");
  }
  state.fields = structuredClone(projection.fields);
  if (projection.continuity) {
    state.continuity = structuredClone(projection.continuity);
  }
  for (const mark of Object.values(state.fields)) {
    if (mark) state.order = Math.max(state.order, mark.order);
  }
}

/** Capture the facts to return on ack; never install speculative marks here. */
export function layoutCommitProjection(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
): ShellLayoutCommits {
  const { epoch, order, fields, continuity, pending } = owner(prefs);
  const projected = { order, fields: { ...fields }, continuity };
  for (const change of pending.get(tx) ?? []) {
    applyLayoutMark(projected, change);
  }
  return structuredClone({
    epoch,
    fields: projected.fields,
    continuity: projected.continuity,
  });
}

export function expectedLayout(value: unknown): LayoutRevision | undefined {
  if (value === undefined) return;
  const revision = value as Partial<LayoutRevision> | null;
  if (
    typeof revision?.epoch !== "string" || !revision.epoch ||
    typeof revision.order !== "number" ||
    !Number.isSafeInteger(revision.order) || revision.order < 0
  ) {
    throw new HarnessError("params", "Expected a layout field revision");
  }
  return { epoch: revision.epoch, order: revision.order };
}

/** Called inside the same local write as the preference change. */
export function requireLayoutRevision(
  prefs: Prefs<Preferences>,
  field: ShellLayoutField,
  expected?: LayoutRevision,
): void {
  if (!expected) return;
  const state = owner(prefs);
  if (
    state.epoch !== expected.epoch ||
    (state.fields[field]?.order ?? 0) !== expected.order
  ) {
    throw layoutSuperseded();
  }
}

export function layoutSuperseded(): ExecutionFailure {
  const conflict = new ExecutionFailure({
    code: LAYOUT_SUPERSEDED,
    retry: "none",
  });
  // The rejected writer envelope carries the message for non-storage errors.
  conflict.message = LAYOUT_SUPERSEDED;
  return conflict;
}

/** Queue before Prefs.set queues publication; rollback discards both callbacks. */
export function markLayoutCommit(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  fields: readonly ShellLayoutField[],
  intent?: Readonly<Pick<IntentIdentity, "clientID" | "key">>,
): void {
  if (!fields.length) return;
  const request = intent
    ? { clientID: intent.clientID, key: intent.key }
    : null;
  const state = owner(prefs);
  const pending = state.pending.get(tx) ?? [];
  const touched = SHELL_CHROME_FIELDS.filter((field) => fields.includes(field));
  const change: PendingCommit = { fields, request };
  if (touched.length) {
    const continuity = {
      ...(pending.findLast((mark) => mark.continuity)?.continuity ??
        state.continuity),
    };
    for (const field of touched) {
      continuity[field] = { token: randomID(), request };
    }
    prefs.writeLayoutContinuity(continuity, tx);
    change.continuity = continuity;
  }
  prefs.db.afterCommit(tx, function installLayoutMark() {
    state.pending.delete(tx);
    applyLayoutMark(state, change);
  });
  pending.push(change);
  state.pending.set(tx, pending);
}

function applyLayoutMark(
  state: LayoutMarks,
  { fields, request, continuity }: PendingCommit,
) {
  const mark = { order: ++state.order, request };
  for (const field of fields) state.fields[field] = mark;
  if (continuity) state.continuity = continuity;
}

/** Whole-layout writes can change or remove multiple keyed disclosures. */
export function changedDisclosures(
  before: ShellLayout,
  after: ShellLayout,
): DisclosureLayoutField[] {
  const fields: DisclosureLayoutField[] = [];
  if (before.discoveredCollapsed !== after.discoveredCollapsed) {
    fields.push("discoveredCollapsed");
  }
  for (
    const [name, kind] of [["projectCollapsed", "project"], [
      "treeCollapsed",
      "tree",
    ]] as const
  ) {
    for (
      const key of new Set([
        ...Object.keys(before[name] ?? {}),
        ...Object.keys(after[name] ?? {}),
      ])
    ) {
      if (before[name]?.[key] !== after[name]?.[key]) {
        fields.push(`${kind}:${key}`);
      }
    }
  }
  return fields;
}

/** A whole-layout preference write supersedes the same guarded fields as the
 * serving path, within the transaction that writes the preference and receipt. */
export function markWholeLayoutCommit(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  value: ShellLayout,
  intent?: Readonly<Pick<IntentIdentity, "clientID" | "key">>,
): ShellLayoutField[] {
  const fields = [
    ...SHELL_CHROME_FIELDS,
    ...changedDisclosures(prefs.get().shellLayout, value),
  ];
  markLayoutCommit(prefs, tx, fields, intent);
  return fields;
}
