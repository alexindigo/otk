// SPDX-License-Identifier: LGPL-3.0-only
import type { StoreWrite } from "../db.ts";
import type { Finishes } from "./finishes.ts";
import type { SessionOwners } from "./session-owners.ts";

export type StartupHistoryFact = {
  id: string;
  parentID?: string;
  /** Only proven terminal evidence for a non-deleted row. */
  terminal?: number;
};

export type StartupHistoryCommand = {
  instance: string;
  firstSeen: number;
  rows: readonly StartupHistoryFact[];
};

/** Execute in the writer's already-open transaction. No serving callbacks or
 * publication run here: the returned facts are only delivered after commit. */
export function writeStartupHistory(
  owners: SessionOwners,
  finishes: Finishes,
  tx: StoreWrite,
  command: StartupHistoryCommand,
): {
  accepted: number[];
  claimed: string[];
  conflicts: { id: string; owner: string }[];
  terminals: { id: string; terminal: number }[];
} {
  const accepted: number[] = [];
  const claimed: string[] = [];
  const conflicts: { id: string; owner: string }[] = [];
  const tokens = new Map<string, number>();
  for (const [index, row] of command.rows.entries()) {
    const keys = row.parentID && row.parentID !== row.id
      ? [row.id, row.parentID]
      : [row.id];
    const missing = keys.filter((key) => owners.get(key) === undefined);
    const conflict = owners.claim(
      command.instance,
      keys,
      command.firstSeen,
      tx,
    );
    if (conflict) {
      conflicts.push(conflict);
      continue;
    }
    accepted.push(index);
    claimed.push(...missing);
    if (
      row.terminal !== undefined && row.terminal > (tokens.get(row.id) ?? 0)
    ) {
      tokens.set(row.id, row.terminal);
    }
  }
  const terminals = [];
  for (const [id, terminal] of tokens) {
    if (terminal <= finishes.token(id)) continue;
    finishes.observe(id, terminal, tx);
    terminals.push({ id, terminal });
  }
  return { accepted, claimed, conflicts, terminals };
}
