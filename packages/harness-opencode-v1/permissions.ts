// SPDX-License-Identifier: LGPL-3.0-only
import type { PermissionsCapability } from "@otk/harness";
import {
  belongsToSession,
  type PermissionRequest,
  type SessionLookup,
} from "@otk/protocol";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { mapPermission } from "./map.ts";
import type { RawPermission } from "./types.ts";
import { replyIdentity, replyTerminal } from "./pending-reply.ts";
/** Instance routing stays native metadata, never part of the neutral request. */
export interface PendingPermission {
  request: PermissionRequest;
  directory?: string;
  generation?: number;
  tool?: RawPermission["tool"];
}
export function permissions(
  client: Client,
  directory: Directory,
  entry: SessionLookup,
  pending: () => Iterable<PendingPermission>,
): PermissionsCapability {
  return {
    pendingReply: {
      identify(id) {
        const row = [...pending()].find(({ request }) => request.id === id);
        return row &&
          replyIdentity(
            id,
            row.request.sessionID,
            row.directory ?? directory.cached(row.request.sessionID),
            row.tool,
          );
      },
      async current(identity, signal) {
        const rows = await client.json<RawPermission[]>("/permission", {
          lane: "control",
          query: { directory: identity.directory },
          signal,
        });
        const raw = rows.find((row) =>
          row.id === identity.requestID &&
          ids.encode(row.sessionID) === identity.sessionID &&
          (!identity.tool ||
            row.tool?.callID === identity.tool.callID &&
              row.tool?.messageID === identity.tool.messageID)
        );
        return raw && mapPermission(raw);
      },
      terminal: (identity, signal) => replyTerminal(client, identity, signal),
    },
    async currentPermissions(sessionID, signal) {
      ids.decode(sessionID);
      const location = await directory.resolve(sessionID, signal);
      const rows = await client.json<RawPermission[]>("/permission", {
        lane: "control",
        query: { directory: location },
        signal,
      });
      const times = new Map(
        [...pending()].map(({ request }) => [request.id, request.time]),
      );
      return rows.map((row) => mapPermission(row, times.get(row.id))).filter((
        request,
      ) => belongsToSession(request.sessionID, sessionID, entry));
    },
    async replyPermission(input, operation) {
      ids.decode(input.sessionID);
      const asking = [...pending()].find(({ request }) =>
        request.id === input.requestID && request.sessionID === input.sessionID
      );
      const target = asking?.directory ??
        await directory.resolve(input.sessionID);
      await client.json(
        `/permission/${encodeURIComponent(input.requestID)}/reply`,
        {
          lane: "interactive",
          method: "POST",
          ...(operation
            ? { classification: "effect" as const, operation }
            : {}),
          query: { directory: target },
          body: { reply: input.reply, message: input.message },
        },
      );
    },
    listPermissions(sessionID, signal) {
      ids.decode(sessionID);
      return new Promise((resolve) => {
        signal?.throwIfAborted();
        resolve(
          [...pending()].map(({ request }) => request).filter((request) =>
            belongsToSession(request.sessionID, sessionID, entry)
          ).map((request) => structuredClone(request)),
        );
      });
    },
  };
}
