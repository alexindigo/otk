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
}

export interface SchedulingRecord {
  messageID: string;
  intent: "queue" | "steer";
  state: LedgerState;
}

export type Decision =
  | { kind: "hand"; mode: "queue" | "steer" | "idle" }
  | { kind: "hold"; reason: WaitReason }
  | { kind: "none" };

/** V1 hands a Queue prompt only into a qualified idle session. Terminal
 * processes are OTK's own and are not native activity. */
export function nativeIdle(row: IndexMetadata | undefined): boolean {
  return !!row && !row.deleted && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown" && row.status === "idle" &&
    !row.activity?.completion?.pending.length &&
    !row.activity?.completion?.continuation?.length;
}

function waitsForUser(row: IndexMetadata | undefined): boolean {
  return !!row &&
    (row.attention.permissions > 0 || row.attention.questions > 0);
}

function activityKnown(row: IndexMetadata | undefined): boolean {
  return !!row && row.activityAuthority !== "stale" &&
    row.activityAuthority !== "unknown";
}

const sessionWide = new Set<WaitReason>([
  "disconnected",
  "session-unavailable",
  "activity-unknown",
  "waiting-for-user",
  "current-reply",
  "session-operation",
]);

/** A prompt behind a held one waits for the same session condition, or for
 * that earlier prompt when the condition is the earlier prompt's own. */
export function inherited(earlier: LedgerState): WaitReason {
  return earlier.phase === "waiting" && sessionWide.has(earlier.reason)
    ? earlier.reason
    : "earlier-prompt";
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
  if (earlier.some(({ state }) => state.phase === "handed")) {
    return { kind: "hold", reason: "earlier-prompt" };
  }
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
  if (steer) return { kind: "hand", mode: "steer" };
  // Native refused a model or agent change while busy: only an idle session
  // can take it, so retrying earlier would only repeat the refusal.
  if (
    state.phase === "waiting" && state.reason === "selection-change" &&
    !nativeIdle(facts.metadata)
  ) return { kind: "hold", reason: "selection-change" };
  if (capability.queue === "native") return { kind: "hand", mode: "queue" };
  if (!activityKnown(facts.metadata)) {
    return { kind: "hold", reason: "activity-unknown" };
  }
  return nativeIdle(facts.metadata)
    ? { kind: "hand", mode: "idle" }
    : { kind: "hold", reason: "current-reply" };
}
