// SPDX-License-Identifier: LGPL-3.0-only
import { V2MissingSession } from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { millis, type SessionFacts } from "./metadata.ts";
import { runBoundedConcurrency } from "./startup-chunks.ts";

export interface WorkerSessionFactsBatch {
  native: boolean;
  items: SessionFacts[];
}

export interface HydrateResyncOwnersOptions {
  initialOwners: Iterable<string>;
  active: Readonly<Record<string, unknown>>;
  readWorkerFacts?(
    encodedIDs: readonly string[],
    signal: AbortSignal,
  ): Promise<WorkerSessionFactsBatch | undefined>;
  readCached(
    encodedID: string,
    signal: AbortSignal,
  ): Promise<SessionFacts | undefined>;
  readLive(nativeID: string, signal: AbortSignal): Promise<SessionFacts>;
  signal: AbortSignal;
  diagnostic(error: unknown): void;
  concurrency?: number;
}

/** Batch-hydrate non-active resync owners through one worker SQLite read and
 * reserve live HTTP activity reads strictly for active sessions or DB misses. */
export async function hydrateResyncOwners(
  options: HydrateResyncOwnersOptions,
): Promise<SessionFacts[]> {
  const {
    initialOwners,
    active,
    readWorkerFacts,
    readCached,
    readLive,
    signal,
    diagnostic,
    concurrency = 8,
  } = options;
  const owners = new Set(initialOwners);
  if (!owners.size) return [];

  const workerFacts = new Map<string, SessionFacts>();
  if (readWorkerFacts) {
    try {
      const batch = await readWorkerFacts(
        [...owners].map((id) => ids.encode(id)),
        signal,
      );
      if (batch?.native) {
        for (const row of batch.items) workerFacts.set(row.id, row);
      }
    } catch (error) {
      signal.throwIfAborted();
      diagnostic(error);
    }
  }

  const sessions = new Map<string, SessionFacts>();
  const processed = new Set<string>();
  while (true) {
    signal.throwIfAborted();
    const pending = [...owners].filter((id) => !processed.has(id));
    if (!pending.length) break;
    for (const id of pending) processed.add(id);

    const liveNeeded: string[] = [];
    for (const id of pending) {
      const fromDb = workerFacts.get(id);
      if (fromDb && !active[id]) {
        sessions.set(id, fromDb);
        if (fromDb.parentID) owners.add(fromDb.parentID);
      } else {
        liveNeeded.push(id);
      }
    }

    if (liveNeeded.length) {
      await runBoundedConcurrency(
        liveNeeded,
        concurrency,
        async (id) => {
          let cached = workerFacts.get(id);
          if (!cached) {
            try {
              cached = await readCached(ids.encode(id), signal);
            } catch (error) {
              signal.throwIfAborted();
              diagnostic(error);
            }
          }
          try {
            const live = await readLive(id, signal);
            const raw: SessionFacts = cached &&
                millis(cached.time.idle) === millis(live.time.idle) &&
                cached.runID === live.runID &&
                cached.legacyAcknowledgement !== undefined
              ? { ...live, legacyAcknowledgement: cached.legacyAcknowledgement }
              : live;
            sessions.set(id, raw);
            if (raw.parentID) owners.add(raw.parentID);
          } catch (error) {
            signal.throwIfAborted();
            if (cached && !(error instanceof V2MissingSession)) {
              sessions.set(id, cached);
              if (cached.parentID) owners.add(cached.parentID);
            } else {
              diagnostic(error);
            }
          }
        },
        signal,
      );
    }
  }
  return [...sessions.values()];
}
