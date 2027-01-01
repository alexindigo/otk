// SPDX-License-Identifier: LGPL-3.0-only
import type {
  IndexMetadata,
  LedgerState,
  PromptDeliveryCapability,
  WaitReason,
} from "@otk/protocol";

/** Current facts about the target session, sampled when a fact arrives. */
export interface SessionFacts {
  connected: boolean;
  /** The native target exists and accepts work. */
  available: boolean;
  /** Missing when the index has no row for the session. */
  metadata?: IndexMetadata;
  /** How many times the session's native activity evidence changed in this
   * process. Missing counts as none. */
  activityRevision?: number;
  /** Current entity settlement proves this automation is deliverable. */
  automationEligible?: boolean;
}

/** A native condition that kept a handed record from native admission
 * (addendum 4). It is remembered apart from the displayed wait reason, so a
 * later hold with another reason cannot release it. */
export interface HandoffBlock {
  reason: WaitReason;
  /** The activity revision at the deferral; -1 when restored without one. */
  since: number;
}

export interface SchedulingRecord {
  messageID: string;
  intent: "queue" | "steer";
  /** Commands and shell are handed over at once (addendum 1). */
  kind?: "prompt" | "command" | "shell";
  state: LedgerState;
  automation?: boolean;
  /** The native blocker this record is held behind, if any. */
  blocker?: HandoffBlock;
}

export type Decision =
  | { kind: "hand"; mode: "queue" | "steer" | "idle" }
  | { kind: "hold"; reason: WaitReason }
  | { kind: "none" };

/** Conservative idle check for legacy unknown-outcome recovery and started-row
 * settlement: requires no pending work or continuations. Terminal processes
 * are OTK's own and are not native activity. */
export function nativeIdle(row: IndexMetadata | undefined): boolean {
  return !!row && !row.deleted && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown" && row.status === "idle" &&
    !row.activity?.completion?.pending.length &&
    !row.activity?.completion?.continuation?.length;
}

/** Turn-level idle readiness for prompt scheduling and blocker clearance.
 * Background jobs tracked in `completion.pending` (subagents, shells and
 * confirmation reads) keep UI completion lamps and recovery conservative
 * without blocking prompt admission; own turn continuations
 * (`completion.continuation`) still hold admission. */
export function promptSelectionIdle(row: IndexMetadata | undefined): boolean {
  return !!row && !row.deleted && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown" && row.status === "idle" &&
    !row.activity?.completion?.continuation?.length;
}

/** Normalize activity evidence for blocker clearance: exclude `completion.pending`
 * (transient `start:<uuid>`, `native-confirmation`, background `result:*` jobs)
 * and `completion.confirmed` bookkeeping so a refused admission's `#admit` /
 * `#confirmCompletion` cycle cannot manufacture its own activity revision bump
 * and spin. Retain non-`start:` `completion.continuation` entries plus other
 * activity fields. */
export function normalizedActivityForEvidence(
  activity: IndexMetadata["activity"],
): Record<string, unknown> | null {
  if (!activity) return null;
  const { completion, ...rest } = activity;
  const continuation = completion?.continuation?.filter((key) =>
    !key.startsWith("start:")
  );
  const result: Record<string, unknown> = {
    ...rest,
    ...(continuation?.length ? { completion: { continuation } } : {}),
  };
  return Object.keys(result).length ? result : null;
}

/** The facts that can clear a native blocker: activity and native selection
 * changes, never attention, titles, transient `start:` admissions, or a
 * repeated notification. */
export function activityEvidence(row: IndexMetadata | undefined): string {
  return JSON.stringify(
    row
      ? [
        row.status,
        row.activityAuthority ?? null,
        normalizedActivityForEvidence(row.activity),
        row.retry ?? null,
        row.agent ?? null,
        !!row.deleted,
      ]
      : null,
  );
}

/** The record's blocker. A record restored in a selection wait without one
 * (a restart) needs only a current idle session. */
export function heldBlocker(
  record: Pick<SchedulingRecord, "state" | "blocker">,
): HandoffBlock | undefined {
  if (record.blocker) return record.blocker;
  const { state } = record;
  return state.phase === "waiting" && state.reason === "selection-change"
    ? { reason: "selection-change", since: -1 }
    : undefined;
}

/** A blocker clears only on fresh evidence: native activity changed since
 * the deferral and the session is now turn-idle. Unchanged facts, attention
 * or a new admission never clear it. */
export function blockerCleared(
  block: HandoffBlock,
  facts: Pick<SessionFacts, "metadata" | "activityRevision">,
): boolean {
  return promptSelectionIdle(facts.metadata) &&
    (facts.activityRevision ?? 0) > block.since;
}

export const BLOCKER_RECHECK_DELAYS_MS: readonly number[] = [
  1000,
  3000,
  8000,
];

/** Bounded backoff delay for re-checking a blocker when the index already
 * reports the session turn-idle (e.g. transient inbox-unavailable read or
 * native active-roster lag where no further activity event may arrive).
 * Returns `undefined` when busy, already cleared, or retries are exhausted. */
export function nextBlockerRecheckDelay(
  block: HandoffBlock,
  facts: Pick<SessionFacts, "metadata" | "activityRevision">,
  attempts: number,
  delays: readonly number[] = BLOCKER_RECHECK_DELAYS_MS,
): number | undefined {
  if (!promptSelectionIdle(facts.metadata)) return undefined;
  if (blockerCleared(block, facts)) return undefined;
  if (attempts < 0 || attempts >= delays.length) return undefined;
  return delays[attempts];
}

function waitsForUser(row: IndexMetadata | undefined): boolean {
  return !!row &&
    (row.attention.permissions > 0 || row.attention.questions > 0);
}

export function activityKnown(row: IndexMetadata | undefined): boolean {
  return !!row && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown";
}

/** Whether a scheduling decision requires a live session hydrate because
 * metadata is absent or the hold depends on non-current activity authority
 * (including stale waiting-for-user attention counts before refresh). */
export function decisionNeedsLiveHydrate(
  decision: Decision,
  metadata: IndexMetadata | undefined,
): boolean {
  if (decision.kind === "none") return false;
  if (!metadata) return true;
  if (decision.kind !== "hold") return false;
  if (decision.reason === "activity-unknown") return true;
  return !activityKnown(metadata) &&
    (decision.reason === "selection-change" ||
      decision.reason === "current-reply" ||
      decision.reason === "waiting-for-user");
}

/** Legacy unknown-outcome recovery proves absence only when native is idle
 * before and after scanning history (`wasIdle && this.#idle(id)`). */
export function legacyObservationNeedsLiveHydrate(
  state: LedgerState,
  supportsExactCheck: boolean,
  metadata: IndexMetadata | undefined,
): boolean {
  return !supportsExactCheck && state.phase === "unknown" &&
    !activityKnown(metadata);
}

const sessionWide = new Set<WaitReason>([
  "disconnected",
  "session-unavailable",
  "activity-unknown",
  "waiting-for-user",
  "current-reply",
  "session-operation",
  "shell-running",
]);

/** A prompt behind a held one waits for the same session condition, or for
 * that earlier prompt when the condition is the earlier prompt's own. */
export function inherited(earlier: LedgerState): WaitReason {
  return earlier.phase === "waiting" && sessionWide.has(earlier.reason)
    ? earlier.reason
    : "earlier-prompt";
}

/** Behind a handoff in flight: a running shell command is named, since
 * native runs it outside a session turn and would not order input after it
 * (addendum 1, decision on 2.x shells). */
export function inFlightReason(
  flight: Pick<SchedulingRecord, "kind">,
): WaitReason {
  return flight.kind === "shell" ? "shell-running" : "earlier-prompt";
}

/** Commands and shell are native operations, not queued prompts. */
export function handedAtOnce(record: Pick<SchedulingRecord, "kind">): boolean {
  return record.kind === "command" || record.kind === "shell";
}

/** Decide one record from the adapter's declared capability and the facts
 * now. Level-triggered: it never depends on having seen an idle edge, and is
 * re-run on every session fact. `earlier` lists the records ahead of this one
 * in the same session, in admission order. */
export function decideDelivery(
  record: SchedulingRecord,
  earlier: readonly SchedulingRecord[],
  capability: PromptDeliveryCapability,
  facts: SessionFacts,
): Decision {
  const { state } = record;
  if (state.phase !== "admitted" && state.phase !== "waiting") {
    return { kind: "none" };
  }
  if (state.phase === "waiting" && state.reason === "consent") {
    return { kind: "none" };
  }
  if (!facts.connected) return { kind: "hold", reason: "disconnected" };
  if (!facts.available || facts.metadata?.deleted) {
    return { kind: "hold", reason: "session-unavailable" };
  }
  // One operation in flight per session keeps native admission in order.
  const flight = earlier.find(({ state }) => state.phase === "handed");
  if (flight) return { kind: "hold", reason: inFlightReason(flight) };
  // A command or shell command is never held behind a reply, the queue or a
  // pending question: it goes now, as before it joined the ledger.
  if (handedAtOnce(record)) return { kind: "hand", mode: "idle" };
  const steer = record.intent === "steer" && capability.steer;
  // A Queue prompt never overtakes an earlier prompt OTK still holds. An
  // explicit Steer may, as before.
  const ahead = earlier.find(({ state }) =>
    state.phase === "admitted" || state.phase === "waiting"
  );
  if (ahead && !steer) return { kind: "hold", reason: inherited(ahead.state) };
  if (waitsForUser(facts.metadata)) {
    return { kind: "hold", reason: "waiting-for-user" };
  }
  // Native proved this record could not be admitted yet (a selection change
  // into a busy session, or V1 found a reply running). Retrying before fresh
  // evidence clears it would only repeat the deferral.
  const block = heldBlocker(record);
  if (block && !blockerCleared(block, facts)) {
    return { kind: "hold", reason: block.reason };
  }
  if (steer) return { kind: "hand", mode: "steer" };
  if (capability.queue === "native") return { kind: "hand", mode: "queue" };
  if (record.automation && facts.automationEligible) {
    return { kind: "hand", mode: "idle" };
  }
  if (!activityKnown(facts.metadata)) {
    return { kind: "hold", reason: "activity-unknown" };
  }
  return promptSelectionIdle(facts.metadata)
    ? { kind: "hand", mode: "idle" }
    : { kind: "hold", reason: "current-reply" };
}
