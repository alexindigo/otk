// SPDX-License-Identifier: LGPL-3.0-only
import {
  type IntentIdentity,
  type Preferences,
  randomID,
  type ShellChromeField,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
} from "@otk/protocol";
import type { Prefs, StoreWrite } from "@otk/store";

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
