// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type { OpenedEcho } from "@otk/protocol";
import type { Seen, Tasks, WriterPublication } from "@otk/store";
import {
  TASK_MEMBERSHIP_CHANGED,
  TASK_MEMBERSHIP_CLOSED,
  TASK_OPEN_NOT_MEMBER,
  TASK_SESSION_UNAVAILABLE,
} from "../features/inbox-task-writes.ts";
import type { ApplicationWrite } from "./durable-commands.ts";

/** Feed the same Inbox owner/listeners used by direct composition after the WAL
 * visibility edge and before the coordinator settles the terminal receipt. */
export function projectInboxAcks(
  tasks: Tasks,
  seen: Seen,
  opened: (principal: string, echo: OpenedEcho) => void,
): (publication: WriterPublication<ApplicationWrite>) => undefined {
  return function applyInboxAck({ name, value }) {
    if (
      !value || typeof value !== "object" || !("tasks" in value) ||
      !("seen" in value)
    ) {
      return undefined;
    }
    // Preserve direct composition order: task open changes the task first;
    // task close clears the Seen marks first.
    if (name === "tasks.open") {
      for (const change of value.tasks) tasks.publishCommitted(change);
    }
    for (const change of value.seen) seen.publishCommitted(change);
    if (name !== "tasks.open") {
      for (const change of value.tasks) tasks.publishCommitted(change);
    }
    if ("openedSession" in value && value.openedSession !== undefined) {
      const { principal, client_id: clientID, intent_key: key } = value.record;
      opened(principal, {
        sessionID: value.openedSession,
        request: { clientID, key },
      });
    }
    return undefined;
  };
}

/** Only a rejected (rolled back) worker command can be recast or re-prepared. */
export function inboxWriterRejection(error: unknown): string | undefined {
  if (
    error instanceof Error && error.name === "WriterRejected" &&
    error.cause === undefined
  ) {
    return error.message;
  }
}

export async function acknowledgedInboxValue<T extends { value: unknown }>(
  completion: Promise<T>,
): Promise<T["value"]> {
  try {
    return (await completion).value;
  } catch (error) {
    const message = inboxWriterRejection(error);
    if (
      message === TASK_MEMBERSHIP_CHANGED ||
      message === TASK_MEMBERSHIP_CLOSED ||
      message === TASK_OPEN_NOT_MEMBER || message === TASK_SESSION_UNAVAILABLE
    ) {
      throw new HarnessError("params", message);
    }
    throw error;
  }
}
