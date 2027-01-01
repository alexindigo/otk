// SPDX-License-Identifier: LGPL-3.0-only
import type { V2Event } from "./stream.ts";

/** Only a durable user-shell message owns a shell completion clock. */
export function completedShellTerminal(message: {
  type?: unknown;
  time?: { completed?: unknown };
}): number | undefined {
  const terminal = message.time?.completed;
  return message.type === "shell" && typeof terminal === "number" &&
      Number.isSafeInteger(terminal) && terminal > 0
    ? terminal
    : undefined;
}

/** SQL mirror of completedShellTerminal, scoped to native session_message. */
export function completedShellPredicateSql(alias = "m"): string {
  return `${alias}.type='shell' AND json_valid(${alias}.data) AND json_type(${alias}.data,'$.time.completed')='integer' AND json_extract(${alias}.data,'$.time.completed') BETWEEN 1 AND 9007199254740991`;
}

/** Mirror native message-updater.ts: session.shell.ended updates a type=shell
 * message at event.created. Generic shell lifecycle events never do so. */
export function sessionShellTerminal(event: V2Event): number | undefined {
  if (event.type === "session.shell.ended") {
    const shell = event.data.shell;
    if (
      typeof event.data.sessionID !== "string" ||
      !shell || typeof shell !== "object" ||
      typeof Reflect.get(shell, "id") !== "string"
    ) return;
    return completedShellTerminal({
      type: "shell",
      time: { completed: event.created },
    });
  }
  if (
    event.type !== "session.message.created" &&
    event.type !== "session.message.updated"
  ) return;
  const message = event.data.message;
  if (!message || typeof message !== "object") return;
  return completedShellTerminal(message);
}

export interface SettledCompletionInput {
  active: boolean;
  busyAfterTerminal: boolean;
  terminal?: number;
  nativeTerminal?: number;
  outcome?: string;
  canConfirmTerminal: boolean;
  inboxAvailable: boolean;
  hasActionableInbox: boolean;
  jobPending: readonly string[];
}

export interface CompletionState {
  pending: readonly string[];
  continuation?: readonly string[];
  confirmed?: number;
}

/** Derive completion state AFTER `client.settled(sid)` returned.
 * Once the native coordinator is settled and `!active`, stranded or parked
 * inbox items are NOT executing continuations: keep `continuation` empty
 * (so OTK truthfully sees the session as idle) while withholding `confirmed`
 * until actionable inbox items drain. `busyAfterTerminal` applies only when
 * confirming a succeeded terminal candidate; interrupted/shutdown turns can
 * retain stale `time.busy > terminal` indefinitely. */
export function settledCompletionState(
  input: SettledCompletionInput,
): CompletionState | undefined {
  const continuation = input.active ? ["native-start"] : [];
  const pending = [
    ...continuation,
    ...input.jobPending,
    ...(input.canConfirmTerminal && input.busyAfterTerminal
      ? ["native-start"]
      : []),
  ];
  const confirmed = input.canConfirmTerminal &&
      input.outcome === "succeeded" &&
      input.inboxAvailable &&
      !input.hasActionableInbox &&
      !pending.length &&
      input.terminal !== undefined &&
      input.nativeTerminal === input.terminal
    ? input.terminal
    : undefined;
  if (!pending.length && !continuation.length && confirmed === undefined) {
    return undefined;
  }
  return {
    pending,
    continuation,
    ...(confirmed !== undefined ? { confirmed } : {}),
  };
}

/** Strip stale `native-admission` and `native-start` markers from both
 * `continuation` and `pending` when `#reviewActivity` proves the run is
 * idle and no fresher admission replaced the pre-read completion entry.
 * Returns `undefined` when nothing remains so the caller deletes the entry. */
export function clearStaleContinuationCompletion(
  completion: CompletionState | undefined,
): CompletionState | undefined {
  if (!completion) return undefined;
  const pending = completion.pending.filter((key) =>
    key !== "native-admission" && key !== "native-start"
  );
  const continuation: string[] = [];
  if (!pending.length && completion.confirmed === undefined) {
    return undefined;
  }
  return { ...completion, pending, continuation };
}
