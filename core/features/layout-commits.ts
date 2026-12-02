// SPDX-License-Identifier: LGPL-3.0-only
import {
  type IntentIdentity,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type Preferences,
  randomID,
  type ShellChromeField,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { Prefs, StoreWrite } from "@otk/store";
import { ExecutionFailure } from "../requests/failures.ts";

const owners = new WeakMap<Prefs<Preferences>, {
  epoch: string;
  order: number;
  fields: Partial<Record<ShellChromeField, ShellLayoutCommit>>;
}>();

function owner(prefs: Prefs<Preferences>) {
  let state = owners.get(prefs);
  if (!state) {
    state = { epoch: randomID(), order: 0, fields: {} };
    owners.set(prefs, state);
  }
  return state;
}

export function layoutCommits(prefs: Prefs<Preferences>): ShellLayoutCommits {
  const { epoch, fields } = owner(prefs);
  return { epoch, fields: { ...fields } };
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
  field: ShellChromeField,
  expected?: LayoutRevision,
): void {
  if (!expected) return;
  const state = owner(prefs);
  if (
    state.epoch !== expected.epoch ||
    (state.fields[field]?.order ?? 0) !== expected.order
  ) {
    throw new ExecutionFailure({ code: LAYOUT_SUPERSEDED, retry: "none" });
  }
}

/** Queue before Prefs.set queues publication; rollback discards both callbacks. */
export function markLayoutCommit(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  fields: readonly ShellChromeField[],
  intent?: Readonly<IntentIdentity>,
): void {
  if (!fields.length) return;
  const request = intent
    ? { clientID: intent.clientID, key: intent.key }
    : null;
  prefs.db.afterCommit(tx, () => {
    const state = owner(prefs);
    const mark = { order: ++state.order, request };
    for (const field of fields) state.fields[field] = mark;
  });
}
