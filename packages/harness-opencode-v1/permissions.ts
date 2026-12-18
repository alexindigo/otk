// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, type PermissionsCapability } from "@otk/harness";
import {
  belongsToSession,
  OperationFailure,
  type PendingReplyIdentity,
  type PermissionOption,
  type PermissionRequest,
  samePendingReply,
  type SessionLookup,
} from "@otk/protocol";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { mapPermission } from "./map.ts";
import type { RawPermission } from "./types.ts";
import { replyIdentity, replyTerminal } from "./pending-reply.ts";

export const permissionOptions = Object.freeze(
  [
    Object.freeze({ id: "once", label: "Allow once", kind: "allow_once" }),
    Object.freeze({
      id: "always",
      label: "Always allow",
      kind: "allow_always",
    }),
    Object.freeze({ id: "reject", label: "Reject", kind: "reject_once" }),
  ] as const satisfies readonly PermissionOption[],
);

export function permissionDecision(optionId: string) {
  const option = permissionOptions.find((value) => value.id === optionId);
  if (!option) throw new HarnessError("params", "Invalid permission option");
  return option.id;
}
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
  generation: () => number,
): PermissionsCapability {
  const identifyRow = (row: PendingPermission) =>
    replyIdentity(
      row.request.id,
      row.request.sessionID,
      row.directory ?? directory.cached(row.request.sessionID),
      row.tool,
    );
  function observed(identity: PendingReplyIdentity) {
    for (const row of pending()) {
      if (row.generation !== generation()) continue;
      const route = identifyRow(row);
      if (route && samePendingReply(route, identity)) {
        return structuredClone(row.request);
      }
    }
  }
  async function current(identity: PendingReplyIdentity, signal?: AbortSignal) {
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
  }
  return {
    pendingReply: {
      identify(id) {
        const row = [...pending()].find(({ request }) => request.id === id);
        return row && identifyRow(row);
      },
      observed,
      current,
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
    async replyPermission(input, operation, verifySettlement) {
      ids.decode(input.sessionID);
      const reply = permissionDecision(input.optionId);
      const asking = [...pending()].find(({ request }) =>
        request.id === input.requestID && request.sessionID === input.sessionID
      );
      const target = asking?.directory ??
        await directory.resolve(input.sessionID);
      const identity = verifySettlement &&
        replyIdentity(input.requestID, input.sessionID, target, asking?.tool);
      await client.json(
        `/permission/${encodeURIComponent(input.requestID)}/reply`,
        {
          lane: "interactive",
          method: "POST",
          ...(operation
            ? { classification: "effect" as const, operation }
            : {}),
          query: { directory: target },
          body: { reply, message: input.message },
        },
      );
      if (verifySettlement) {
        let offered: PermissionRequest | undefined;
        try {
          if (!identity) throw new Error("Missing pending permission location");
          offered = await current(identity, operation?.signal);
        } catch (cause) {
          throw new OperationFailure(
            "unknown",
            "permission.unconfirmed",
            cause,
          );
        }
        if (offered) {
          throw new OperationFailure(
            "rejected",
            "permission.still-pending",
            undefined,
            { reason: "The native request is still pending after the reply." },
          );
        }
      }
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
