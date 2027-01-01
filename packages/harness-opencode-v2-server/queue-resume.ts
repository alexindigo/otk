// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionQueueResumeResult } from "@otk/contract";
import { isActionableInboxType } from "./classify.ts";
import {
  type ActionOperation,
  errorTag,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import type { Messages } from "./messages.ts";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";

export interface InboxResumeCandidate {
  id: string;
  type: string;
  delivery: "queue" | "steer";
}

/** Match OpenCode's native `SessionInbox.plan()` order while excluding
 * `synthetic` items. Among `"steer"` items: `compaction` before leading `user`
 * before `move`, never pulling `compaction` across `move`. With no steers,
 * pick the oldest `"queue"` head regardless of kind (`user`, `compaction`, or
 * `move`). */
export function selectResumeTarget<T extends InboxResumeCandidate>(
  items: readonly T[],
): T | undefined {
  const actionable = items.filter((item) => isActionableInboxType(item.type));
  const steers = actionable.filter((item) => item.delivery === "steer");
  if (steers.length) {
    const firstControl = steers.find((item) =>
      item.type === "compaction" || item.type === "move"
    );
    const leadingUsers: T[] = [];
    for (const item of steers) {
      if (item.type !== "user") break;
      leadingUsers.push(item);
    }
    if (
      firstControl &&
      (leadingUsers.length === 0 || firstControl.type === "compaction")
    ) {
      return firstControl;
    }
    if (leadingUsers.length) return leadingUsers[0];
  }
  return actionable.find((item) => item.delivery === "queue");
}

export function isInboxConflictFailure(cause: unknown): boolean {
  if (errorTag(cause) === "ConflictError") return true;
  if (cause instanceof OperationFailure) {
    if (cause.facts?.status === 409) return true;
    if (cause.cause instanceof V2HttpFailure && cause.cause.status === 409) {
      return true;
    }
  }
  return cause instanceof V2HttpFailure && cause.status === 409;
}

export function isInboxUpdateUnsupported(cause: unknown): boolean {
  if (
    cause instanceof V2MissingSession ||
    errorTag(cause) === "SessionNotFoundError"
  ) {
    return false;
  }
  const status = cause instanceof OperationFailure
    ? cause.facts?.status ??
      (cause.cause instanceof V2HttpFailure ? cause.cause.status : undefined)
    : cause instanceof V2HttpFailure
    ? cause.status
    : undefined;
  return status === 404 || status === 405 || status === 501;
}

function unsupportedResumeFailure(cause: unknown): OperationFailure {
  return new OperationFailure("rejected", "native.unsupported", cause, {
    reason: "This OpenCode server does not support resuming queued items.",
  });
}

/** Explicit OpenCode v2.5.1 fallback when `POST /api/session/:id/wake` is not
 * available: toggle the next actionable item's delivery mode to `"steer"`
 * (`queue -> steer`, or `steer -> queue -> steer`). */
export async function resumeInboxViaDeliveryUpdate(
  client: Pick<V2Client, "effect">,
  sessionID: string,
  item: InboxResumeCandidate,
  operation?: ActionOperation,
): Promise<SessionQueueResumeResult> {
  if (item.delivery === "queue") {
    try {
      await client.effect(
        (api) =>
          api.session.inbox.update({
            sessionID,
            inboxID: item.id,
            delivery: "steer",
          }),
        operation,
      );
      return { outcome: "resumed" };
    } catch (cause) {
      if (isInboxConflictFailure(cause)) return { outcome: "already-running" };
      if (isInboxUpdateUnsupported(cause)) {
        throw unsupportedResumeFailure(cause);
      }
      throw cause;
    }
  }
  try {
    await client.effect(
      (api) =>
        api.session.inbox.update({
          sessionID,
          inboxID: item.id,
          delivery: "queue",
        }),
      operation,
    );
  } catch (cause) {
    if (isInboxConflictFailure(cause)) return { outcome: "already-running" };
    if (isInboxUpdateUnsupported(cause)) throw unsupportedResumeFailure(cause);
    throw cause;
  }
  try {
    await client.effect(
      (api) =>
        api.session.inbox.update({
          sessionID,
          inboxID: item.id,
          delivery: "steer",
        }),
      operation,
    );
    return { outcome: "resumed" };
  } catch (cause) {
    if (isInboxConflictFailure(cause)) return { outcome: "already-running" };
    throw new OperationFailure(
      "unknown",
      "session.queue.step2-failed",
      cause,
      {
        reason:
          "The queued message was moved to queue mode, but waking the session failed.",
        recovery: "Click Resume queue again to steer and wake the session.",
      },
    );
  }
}

export interface ResumeSessionQueueDeps {
  client: () => V2Client;
  reader: Pick<Messages, "inbox">;
}

/** Explicit user-invoked wake/resume of an idle session's durable native inbox,
 * serialized on the session's V2Client sequence. */
export function resumeSessionQueue(
  deps: ResumeSessionQueueDeps,
  id: string,
  operation?: ActionOperation,
): Promise<SessionQueueResumeResult> {
  const native = ids.decode(id);
  const client = deps.client();
  return client.sequence(native, async () => {
    const signal = operation?.signal ?? client.signal;
    const raw = await client.read(
      (api) => api.session.get({ sessionID: native }, { signal }),
      signal,
      "control",
    );
    if (raw.revert) {
      throw new OperationFailure("rejected", "session.reverted", undefined, {
        reason: "Cannot resume queued items while a revert is staged.",
      });
    }
    const active = await client.read(
      (api) => api.session.active({ signal }),
      signal,
      "control",
    );
    if (active[native] !== undefined) {
      return { outcome: "already-running" };
    }
    const inbox = await deps.reader.inbox(id, signal, undefined, "send");
    if (inbox.state === "unsupported") {
      throw new OperationFailure("rejected", "native.unsupported", undefined, {
        reason: "Queued messages aren't available on this server.",
      });
    }
    const target = selectResumeTarget(inbox.items);
    if (!target) {
      return { outcome: "empty" };
    }
    const wake = await client.postOptionalSessionWake(native, operation);
    if (wake === "woken") {
      return { outcome: "resumed" };
    }
    return await resumeInboxViaDeliveryUpdate(
      client,
      native,
      target,
      operation,
    );
  }, operation);
}
