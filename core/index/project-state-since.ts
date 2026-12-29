// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectStatus } from "@otk/protocol";

function parseStoredState(value: string): ProjectStatus | undefined {
  switch (value) {
    case "blocked":
    case "finished":
    case "working":
    case "dependencies":
    case "none":
      return value;
    default:
      return undefined;
  }
}

export function parseStoredProjectStates(
  rows: ReadonlyMap<string, { state: string; since: number }>,
): Map<string, StoredProjectState> {
  const result = new Map<string, StoredProjectState>();
  for (const [directory, row] of rows) {
    const state = parseStoredState(row.state);
    if (state && Number.isSafeInteger(row.since) && row.since > 0) {
      result.set(directory, { state, since: row.since });
    }
  }
  return result;
}

export type OptionalTimeSource = number | (() => number | undefined);

export interface ProjectStateEvents {
  runStartedAt?: number;
  latestFinish?: number;
  knownFinish?: OptionalTimeSource;
  lastActivity?: OptionalTimeSource;
}

export interface StoredProjectState {
  state: ProjectStatus;
  since: number;
}

export interface ProjectStateTracker {
  stored?: StoredProjectState;
  pending: boolean;
  knownState?: ProjectStatus;
  knownSince?: number;
  unstored?: boolean;
}

export interface ProjectStateDecisionInput {
  state: ProjectStatus;
  tracker?: ProjectStateTracker;
  events: ProjectStateEvents;
  stale: boolean;
  settling: boolean;
  now: number;
}

export interface ProjectStateDecision {
  tracker: ProjectStateTracker;
  stateSince?: number;
  persist?: StoredProjectState;
}

function readOptionalTime(
  source: OptionalTimeSource | undefined,
): number | undefined {
  return typeof source === "function" ? source() : source;
}

/** Clamp a positive wall-clock timestamp so it is never later than now. */
export function clampProjectStateTime(
  time: number | undefined,
  now: number,
): number | undefined {
  if (time === undefined || !Number.isFinite(time) || time <= 0) {
    return undefined;
  }
  return Math.floor(Math.min(time, now));
}

/** Event time when a project transitions into `state`. Never later than now. */
export function projectEventTime(
  state: ProjectStatus,
  events: ProjectStateEvents,
  now: number,
): number {
  const safeNow = Math.floor(now);
  if (state === "working") {
    return clampProjectStateTime(events.runStartedAt, safeNow) ?? safeNow;
  }
  if (state === "finished") {
    return clampProjectStateTime(events.latestFinish, safeNow) ?? safeNow;
  }
  return safeNow;
}

/** Event's own timestamp when known without inventing "now" (for pending states). */
export function pendingEventTime(
  state: ProjectStatus,
  events: ProjectStateEvents,
  now: number,
): number | undefined {
  const safeNow = Math.floor(now);
  if (state === "working") {
    return clampProjectStateTime(events.runStartedAt, safeNow);
  }
  if (state === "finished") {
    return clampProjectStateTime(events.latestFinish, safeNow);
  }
  return undefined;
}

/** Event time on a live state change: use the event's own timestamp only when
 * it is later than the previous state's known time; otherwise the change
 * happened now (Addendum B3 #2). */
export function liveTransitionTime(
  state: ProjectStatus,
  previousSince: number | undefined,
  events: ProjectStateEvents,
  now: number,
): number {
  const safeNow = Math.floor(now);
  const eventTime = pendingEventTime(state, events, safeNow);
  if (
    eventTime !== undefined &&
    (previousSince === undefined || eventTime > previousSince)
  ) {
    return eventTime;
  }
  return safeNow;
}

/** Return a real new event timestamp that occurred after knownSince while another
 * contributing adapter is stale, or undefined when not proven newer (Addendum B2 #2). */
export function staleRealEventTime(
  state: ProjectStatus,
  knownState: ProjectStatus | undefined,
  knownSince: number | undefined,
  events: ProjectStateEvents,
  now: number,
  observedFinish = false,
  observedNone = knownState === "none",
): number | undefined {
  if (state === knownState) return undefined;
  const safeNow = Math.floor(now);
  if (state === "none") {
    // Losing an adapter drops working and blocked, never finished; a finished
    // -> none transition while stale is a real acknowledgement only when this
    // server process itself observed that finish (settled, not pending).
    return observedFinish && Number.isSafeInteger(safeNow) && safeNow > 0
      ? safeNow
      : undefined;
  }
  if (state === "working") {
    const at = clampProjectStateTime(events.runStartedAt, safeNow);
    return at !== undefined && (knownSince === undefined || at > knownSince)
      ? at
      : undefined;
  }
  if (state === "finished") {
    const at = clampProjectStateTime(events.latestFinish, safeNow);
    return at !== undefined && (knownSince === undefined || at > knownSince)
      ? at
      : undefined;
  }
  if (state === "blocked") {
    // Stale adapters cannot emit fresh blockers; entering blocked while stale
    // is a new wait from a live adapter.
    return knownSince === undefined || safeNow > knownSince
      ? safeNow
      : undefined;
  }
  if (state === "dependencies" && observedNone) {
    return knownSince === undefined || safeNow > knownSince
      ? safeNow
      : undefined;
  }
  return undefined;
}

/** Settled `none` after restart when stored state was non-none: latest finish
 * after stored time, else last activity after it, else the stored time. */
export function settledNoneTime(
  storedSince: number,
  events: ProjectStateEvents,
  now: number,
): number {
  const safeNow = Math.floor(now);
  const finish = readOptionalTime(events.knownFinish);
  const finishAfter = finish !== undefined && finish > storedSince
    ? clampProjectStateTime(finish, safeNow)
    : undefined;
  if (finishAfter !== undefined) return finishAfter;
  const activity = readOptionalTime(events.lastActivity);
  const activityAfter = activity !== undefined && activity > storedSince
    ? clampProjectStateTime(activity, safeNow)
    : undefined;
  if (activityAfter !== undefined) return activityAfter;
  return clampProjectStateTime(storedSince, safeNow) ?? safeNow;
}

/** First-start `none` fallback (no stored row): latest finish of its sessions,
 * else last activity known to the index, else undefined (never visit or now). */
export function firstStartNoneTime(
  events: ProjectStateEvents,
  now: number,
): number | undefined {
  const safeNow = Math.floor(now);
  const finish = clampProjectStateTime(
    readOptionalTime(events.knownFinish),
    safeNow,
  );
  if (finish !== undefined) return finish;
  return clampProjectStateTime(readOptionalTime(events.lastActivity), safeNow);
}

/** Pure state-since decision for one project entity across startup, reconnect,
 * first start, and live transitions (Plan B3 + Addenda B1-B5). */
export function decideProjectStateSince(
  input: ProjectStateDecisionInput,
): ProjectStateDecision {
  const { state, tracker, events, stale, settling } = input;
  const now = Math.floor(input.now);

  // Phase 1: startup or reconnect settling. Never persist, never invent `now`,
  // and never promote a settling observation into settled `knownState`.
  if (settling) {
    if (tracker?.stored) {
      const { stored } = tracker;
      const shown = state === stored.state
        ? clampProjectStateTime(stored.since, now) ?? stored.since
        : pendingEventTime(state, events, now);
      return {
        tracker: {
          stored,
          pending: true,
          knownState: tracker.knownState,
          knownSince: tracker.knownSince,
          unstored: tracker.unstored,
        },
        stateSince: shown,
      };
    }
    const next: ProjectStateTracker = tracker ?? { pending: false };
    const shown = tracker?.unstored && state === tracker.knownState &&
        tracker.knownSince !== undefined
      ? clampProjectStateTime(tracker.knownSince, now)
      : pendingEventTime(state, events, now);
    return { tracker: next, stateSince: shown };
  }

  // Phase 2: live operation with stale authority. Never freeze real newer
  // events from healthy adapters, never pair mismatched states and times,
  // and preserve `unstored` across stale observations.
  if (stale) {
    const knownState = tracker?.knownState ?? tracker?.stored?.state;
    const knownSince = tracker?.knownSince ?? tracker?.stored?.since;
    const observedFinish = tracker?.knownState === "finished";
    const observedNone = tracker?.knownState === "none";
    const freshEvent = staleRealEventTime(
      state,
      knownState,
      knownSince,
      events,
      now,
      observedFinish,
      observedNone,
    );
    if (freshEvent !== undefined) {
      const nextStored: StoredProjectState = { state, since: freshEvent };
      return {
        tracker: {
          stored: nextStored,
          pending: false,
          knownState: state,
          knownSince: freshEvent,
        },
        stateSince: freshEvent,
        persist: nextStored,
      };
    }
    const next: ProjectStateTracker = tracker
      ? {
        stored: tracker.stored,
        pending: tracker.stored !== undefined,
        knownState: tracker.knownState,
        knownSince: tracker.knownSince,
        ...(tracker.unstored ? { unstored: true } : {}),
      }
      : { pending: false };
    const shownSince = state === knownState || state === "none"
      ? clampProjectStateTime(knownSince, now)
      : pendingEventTime(state, events, now);
    return { tracker: next, stateSince: shownSince };
  }

  // Phase 3: settled and authoritative.
  // 3a. Retry a rolled-back or failed write when the same state is observed again.
  if (
    tracker?.unstored && state === tracker.knownState &&
    tracker.knownSince !== undefined
  ) {
    const since = clampProjectStateTime(tracker.knownSince, now) ?? now;
    const nextStored: StoredProjectState = { state, since };
    return {
      tracker: {
        stored: nextStored,
        pending: false,
        knownState: state,
        knownSince: since,
      },
      stateSince: since,
      persist: nextStored,
    };
  }

  // 3b. Settle a pending stored row after startup or reconnect.
  if (tracker?.pending && tracker.stored) {
    const { stored } = tracker;
    if (state === stored.state) {
      const since = clampProjectStateTime(stored.since, now) ?? stored.since;
      return {
        tracker: {
          stored,
          pending: false,
          knownState: state,
          knownSince: since,
        },
        stateSince: since,
      };
    }
    const since = state === "none"
      ? settledNoneTime(stored.since, events, now)
      : projectEventTime(state, events, now);
    const nextStored: StoredProjectState = { state, since };
    return {
      tracker: {
        stored: nextStored,
        pending: false,
        knownState: state,
        knownSince: since,
      },
      stateSince: since,
      persist: nextStored,
    };
  }

  // 3c. Already settled with a stored row on the same state.
  if (tracker?.stored && state === tracker.knownState) {
    const since = clampProjectStateTime(tracker.knownSince, now) ??
      tracker.knownSince;
    return {
      tracker: since === tracker.knownSince
        ? tracker
        : { ...tracker, knownSince: since },
      stateSince: since,
    };
  }

  // 3d. First start (no stored row) or live transition.
  if (
    !tracker?.stored && state === "none" &&
    (tracker?.knownState === undefined || tracker.knownState === "none")
  ) {
    const since = clampProjectStateTime(tracker?.knownSince, now) ??
      firstStartNoneTime(events, now);
    if (since !== undefined) {
      const nextStored: StoredProjectState = { state: "none", since };
      return {
        tracker: {
          stored: nextStored,
          pending: false,
          knownState: "none",
          knownSince: since,
        },
        stateSince: since,
        persist: nextStored,
      };
    }
    return {
      tracker: {
        pending: false,
        knownState: "none",
        knownSince: undefined,
      },
      stateSince: undefined,
    };
  }

  const since = tracker?.knownState !== undefined
    ? liveTransitionTime(state, tracker.knownSince, events, now)
    : projectEventTime(state, events, now);
  const nextStored: StoredProjectState = { state, since };
  return {
    tracker: {
      stored: nextStored,
      pending: false,
      knownState: state,
      knownSince: since,
    },
    stateSince: since,
    persist: nextStored,
  };
}
