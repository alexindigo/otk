// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestIdentity,
  DigestPriority,
  DirtySession,
} from "@otk/harness";
import type { DigestSessionRecord } from "@otk/store";

export type PendingSessionRow = Pick<
  DigestSessionRecord,
  "id" | "directory" | "time_updated" | "state" | "deleted_at"
>;

/** Managed readers defer scoped pending probes until native readiness is proven. */
export function canAdmitScopedWork(
  managedReader: boolean,
  readerReady: boolean,
): boolean {
  return !managedReader || readerReady;
}

/** Continue draining newly queued scoped sessions only after a non-failed pass;
 * a failed pass retains pending IDs for the next explicit scope or reader.ready
 * signal instead of spinning immediately. */
export function shouldContinueScopedDrain(
  failed: boolean,
  pendingCount: number,
  admitted: boolean,
  aborted: boolean,
): boolean {
  return !failed && pendingCount > 0 && admitted && !aborted;
}

/** Union of all session IDs currently scoped by any active viewer lease. */
export function collectActiveScopedSessions(
  scopes: ReadonlyMap<string, readonly string[]>,
): string[] {
  const ids = new Set<string>();
  for (const sessions of scopes.values()) {
    for (const id of sessions) ids.add(id);
  }
  return [...ids];
}

/** Retain only candidate session IDs still present in at least one live scope. */
export function filterStillScopedSessions(
  chunk: readonly string[],
  scopes: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!chunk.length || !scopes.size) return [];
  const active = new Set(collectActiveScopedSessions(scopes));
  return chunk.filter((id) => active.has(id));
}

/** Only retained, non-deleted sessions with incomplete or invalidated digest state
 * are admitted on scope/attention; cold/unknown keys are never hydrated and
 * `isPending` is short-circuited for missing, deleted, or non-ready rows. */
export function shouldAdmitScopedSession(
  row: Pick<DigestSessionRecord, "state" | "deleted_at"> | undefined,
  isPending: () => boolean,
): boolean {
  if (row === undefined || row.deleted_at !== null) return false;
  return row.state !== "ready" || isPending();
}

/** Filter retained summary rows down to those needing digest admission. */
export function selectScopedPendingRows<T extends PendingSessionRow>(
  rows: readonly T[],
  isPending: (id: string) => boolean,
): T[] {
  return rows.filter((row) =>
    shouldAdmitScopedSession(row, () => isPending(row.id))
  );
}

/** Prefer the freshest observed update clock over a stale persisted digest row. */
export function resolveDirtyUpdated(
  row: Pick<DigestSessionRecord, "time_updated"> | undefined,
  dirty: Pick<DirtySession, "metadata">,
  now = Date.now(),
): number {
  const updated = Math.max(
    row?.time_updated ?? 0,
    dirty.metadata?.timeUpdated ?? 0,
  );
  return updated > 0 ? updated : now;
}

/** Admit a pending session without clobbering targeted message keys or marking an
 * already-queued/active job dirty when no invalidation occurred. */
export function admitPendingSession(
  scheduler: {
    promote(identity: DigestIdentity, priority: DigestPriority): boolean;
    enqueue(
      identity: DigestIdentity,
      priority: DigestPriority,
      dirty?: DirtySession,
    ): void;
  },
  identity: DigestIdentity,
  priority: DigestPriority,
  invalidated: boolean,
  dirty?: DirtySession,
): void {
  if (invalidated || !scheduler.promote(identity, priority)) {
    scheduler.enqueue(identity, priority, dirty);
  }
}
