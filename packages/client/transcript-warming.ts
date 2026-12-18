// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AttentionEntry,
  entityRetainsTranscript,
  type EntityState,
  type IndexEntry,
} from "@otk/protocol";

export const MAX_WARM_FINISHED = 4;

function finishedOriginRank(
  origin: EntityState["terminalOrigin"],
  live: boolean,
): number {
  if (origin === "live") return 2;
  if (origin === "historical") return 0;
  return live ? 2 : 1;
}

/** Bound background transcript retention: always retain live blocked/working
 * sessions, and cap finished-only sessions to the most recent MAX_WARM_FINISHED
 * (preferring live post-baseline finishes over historical startup catch-up). */
export function selectSupervisionRetained(
  candidates: Iterable<EntityState>,
  options?: {
    maxFinished?: number;
    arrivedOrder?: ReadonlyMap<string, number>;
    liveFinishes?: ReadonlySet<string>;
  },
): Set<string> {
  const maxFinished = Math.max(0, options?.maxFinished ?? MAX_WARM_FINISHED);
  const arrived = options?.arrivedOrder;
  const live = options?.liveFinishes;
  const retained = new Set<string>();
  const finished: EntityState[] = [];
  for (const entity of candidates) {
    if (!entityRetainsTranscript(entity)) continue;
    if (entity.state === "blocked" || entity.state === "working") {
      retained.add(entity.id);
    } else if (entity.state === "finished") {
      finished.push(entity);
    }
  }
  if (finished.length <= maxFinished) {
    for (const entity of finished) retained.add(entity.id);
    return retained;
  }
  finished.sort((a, b) => {
    const rankDiff = finishedOriginRank(b.terminalOrigin, !!live?.has(b.id)) -
      finishedOriginRank(a.terminalOrigin, !!live?.has(a.id));
    if (rankDiff !== 0) return rankDiff;
    const ta = a.terminal ?? -Infinity;
    const tb = b.terminal ?? -Infinity;
    if (tb !== ta) return tb > ta ? 1 : -1;
    const arriveDiff = (arrived?.get(b.id) ?? 0) - (arrived?.get(a.id) ?? 0);
    if (arriveDiff !== 0) return arriveDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (let i = 0; i < maxFinished; i++) retained.add(finished[i].id);
  return retained;
}

/** Bound inbox.snapshot attention warming: retain all urgent (permission,
 * question, form) sessions and cap finished-only entries to MAX_WARM_FINISHED. */
export function selectAttentionWarm(
  entries: readonly AttentionEntry[],
  options?: {
    maxFinished?: number;
    entity?: (sessionID: string) => EntityState | undefined;
    entry?: (sessionID: string) => IndexEntry | undefined;
    liveFinishes?: ReadonlySet<string>;
  },
): string[] {
  const maxFinished = Math.max(0, options?.maxFinished ?? MAX_WARM_FINISHED);
  const urgent: string[] = [];
  const finishedOnly: { id: string; index: number }[] = [];
  for (const [index, item] of entries.entries()) {
    if (item.kinds.some((kind) => kind !== "finished")) {
      urgent.push(item.sessionID);
    } else if (item.kinds.length > 0) {
      finishedOnly.push({ id: item.sessionID, index });
    }
  }
  if (finishedOnly.length <= maxFinished) {
    return [...urgent, ...finishedOnly.map(({ id }) => id)];
  }
  const live = options?.liveFinishes;
  finishedOnly.sort((a, b) => {
    const ea = options?.entity?.(a.id);
    const eb = options?.entity?.(b.id);
    const rankDiff = finishedOriginRank(eb?.terminalOrigin, !!live?.has(b.id)) -
      finishedOriginRank(ea?.terminalOrigin, !!live?.has(a.id));
    if (rankDiff !== 0) return rankDiff;
    const ta = ea?.terminal ?? options?.entry?.(a.id)?.timeUpdated ?? -Infinity;
    const tb = eb?.terminal ?? options?.entry?.(b.id)?.timeUpdated ?? -Infinity;
    if (tb !== ta) return tb > ta ? 1 : -1;
    return a.index - b.index;
  });
  return [
    ...urgent,
    ...finishedOnly.slice(0, maxFinished).map(({ id }) => id),
  ];
}
