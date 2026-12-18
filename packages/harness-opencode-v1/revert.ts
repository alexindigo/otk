// SPDX-License-Identifier: LGPL-3.0-only
import type { RevertCapability } from "@otk/harness";
import type {
  ContentSession,
  OperationContext,
  RestoreCapability,
} from "@otk/protocol";
import { type Client, HttpFailure, NativeRequestFailure } from "./client.ts";
import type { BoundaryIdle } from "./boundary-idle.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";

/** True only for a typed, definitively-not-applied HTTP 409 session.busy refusal. */
export function isV1Busy409(cause: unknown): boolean {
  return cause instanceof NativeRequestFailure &&
    cause.outcome === "rejected" &&
    cause.code === "session.busy" &&
    cause.original instanceof HttpFailure &&
    cause.original.status === 409;
}

type IdleObserver = (
  id: string,
) => { idle: BoundaryIdle; close(): void } | undefined;

async function runV1BoundaryUntilIdle(
  id: string,
  observeIdle: IdleObserver | undefined,
  operation: OperationContext | undefined,
  post: (signal?: AbortSignal) => Promise<void>,
): Promise<void> {
  const observation = observeIdle?.(id);
  if (!observation) {
    await post(operation?.signal);
    return;
  }
  const { idle, close } = observation;
  try {
    for (;;) {
      const signal = operation?.signal
        ? AbortSignal.any([operation.signal, idle.signal])
        : idle.signal;
      signal.throwIfAborted();
      const after = idle.edge;
      try {
        await post(signal);
        return;
      } catch (cause) {
        if (!isV1Busy409(cause)) throw cause;
        const waiting = idle.wait(after, operation?.signal);
        await (operation?.wait ? operation.wait(waiting) : waiting);
      }
    }
  } finally {
    close();
  }
}

export function revert(
  client: Client,
  directory: Directory,
  getSession: (id: string, signal?: AbortSignal) => Promise<ContentSession>,
  observeIdle?: IdleObserver,
): RevertCapability {
  return {
    async revert(id, messageID, operation) {
      const path = `/session/${encodeURIComponent(ids.decode(id))}/revert`;
      await runV1BoundaryUntilIdle(
        id,
        observeIdle,
        operation,
        async (signal) => {
          await client.json(path, {
            lane: "interactive",
            method: "POST",
            ...(operation
              ? { classification: "effect" as const, operation }
              : {}),
            signal,
            query: { directory: await directory.resolve(id) },
            body: { messageID },
          });
        },
      );
      await operation?.checkpoint("session-boundary", {
        kind: "session-boundary",
        value: { sessionID: id, messageID },
      });
      return getSession(id, operation?.signal);
    },
  };
}
export function restore(
  client: Client,
  directory: Directory,
  getSession: (id: string, signal?: AbortSignal) => Promise<ContentSession>,
  observeIdle?: IdleObserver,
): RestoreCapability {
  return {
    async restore(id, operation) {
      const path = `/session/${encodeURIComponent(ids.decode(id))}/unrevert`;
      await runV1BoundaryUntilIdle(
        id,
        observeIdle,
        operation,
        async (signal) => {
          await client.json(path, {
            lane: "interactive",
            method: "POST",
            ...(operation
              ? { classification: "effect" as const, operation }
              : {}),
            signal,
            query: { directory: await directory.resolve(id) },
          });
        },
      );
      await operation?.checkpoint("session-boundary", {
        kind: "session-boundary",
        value: { sessionID: id, messageID: null },
      });
      return getSession(id, operation?.signal);
    },
  };
}
