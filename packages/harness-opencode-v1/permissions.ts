// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError, type PermissionsCapability } from "@otk/harness";
import {
  belongsToSession,
  type PermissionOption,
  type PermissionRequest,
  type SessionLookup,
} from "@otk/protocol";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";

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
}
export function permissions(
  client: Client,
  directory: Directory,
  entry: SessionLookup,
  pending: () => Iterable<PendingPermission>,
): PermissionsCapability {
  return {
    async replyPermission(input, operation) {
      ids.decode(input.sessionID);
      const reply = permissionDecision(input.optionId);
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
          body: { reply, message: input.message },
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
