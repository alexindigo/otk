// SPDX-License-Identifier: LGPL-3.0-only
import type { TaskOpenWitness } from "@otk/protocol";
import type { Seen, StoreWrite, Tasks } from "@otk/store";

export type SeenEntry = { sessionID: string; terminal: number; runID?: string };

export type OpenedWrite = {
  sessionID: string;
  opened: boolean;
  proof?: { root: string; task?: TaskOpenWitness };
};

/** Missing or stale positive proof must not leave a Seen mark or reopen a task. */
export function writeSessionOpened(
  tasks: Tasks,
  seen: Seen,
  tx: StoreWrite,
  { sessionID, opened, proof }: OpenedWrite,
  user: string,
): boolean {
  if (opened) {
    if (!proof || tasks.owner(proof.root) !== proof.task?.id) return false;
    if (proof.task) {
      const [task] = tasks.getMany([proof.task.id]);
      // Keep the legacy mark-only contract for a current Open. A mark does
      // not change task visibility; only a stale closure epoch forbids it.
      if (!task || (task.closeRevision ?? 0) !== proof.task.closeRevision) {
        return false;
      }
    }
  }
  seen.setOpened(user, sessionID, opened, tx);
  return opened;
}

export function acknowledgeSessions(
  seen: Seen,
  user: string,
  entries: readonly SeenEntry[],
  tx: StoreWrite,
) {
  return seen.acknowledgeMany(
    user,
    entries.map(({ sessionID, terminal, runID }) => ({
      session: sessionID,
      terminal,
      runID,
    })),
    tx,
  );
}
