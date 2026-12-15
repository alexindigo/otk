// SPDX-License-Identifier: LGPL-3.0-only
import type { Client, NativeOperation } from "./client.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { NativeSessionRead } from "./session-metadata.ts";

type SessionRead = Promise<NativeSessionRead>;
type ReadSession = (id: string) => SessionRead;

export function revert(
  client: Client,
  directory: Directory,
  getSession: ReadSession,
) {
  return {
    async revert(id: string, messageID: string, operation?: NativeOperation) {
      await client.json(
        `/session/${encodeURIComponent(ids.decode(id))}/revert`,
        {
          lane: "interactive",
          method: "POST",
          ...(operation
            ? { classification: "effect" as const, operation }
            : {}),
          query: { directory: await directory.resolve(id) },
          body: { messageID },
        },
      );
      await operation?.checkpoint("session-boundary", {
        kind: "session-boundary",
        value: { sessionID: id, messageID },
      });
      return getSession(id);
    },
  };
}
export function restore(
  client: Client,
  directory: Directory,
  getSession: ReadSession,
): {
  restore(id: string, operation?: NativeOperation): SessionRead;
} {
  return {
    async restore(id, operation) {
      await client.json(
        `/session/${encodeURIComponent(ids.decode(id))}/unrevert`,
        {
          lane: "interactive",
          method: "POST",
          ...(operation
            ? { classification: "effect" as const, operation }
            : {}),
          query: { directory: await directory.resolve(id) },
        },
      );
      await operation?.checkpoint("session-boundary", {
        kind: "session-boundary",
        value: { sessionID: id, messageID: null },
      });
      return getSession(id);
    },
  };
}
