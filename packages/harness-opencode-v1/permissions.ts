// SPDX-License-Identifier: LGPL-3.0-only
import {
  NativeError as HarnessError,
  NativeOperationFailure,
} from "./native-failures.ts";
import {
  belongsToSession,
  type PermissionRequest,
  type SessionLookup,
} from "./pending-facts.ts";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type {
  ApprovalOptionFact,
  PermissionReplyInput,
  PermissionsCapability as ContractPermissions,
} from "@otk/contract";
import type { NativeRequestOptions } from "./client.ts";
import { permissionFact } from "./report-facts.ts";
import type { RawPermission } from "./types.ts";

export const permissionOptions = Object.freeze(
  [
    Object.freeze({ id: "once", label: "Allow once", kind: "allow_once" }),
    Object.freeze({
      id: "always",
      label: "Always allow",
      kind: "allow_always",
    }),
    Object.freeze({ id: "reject", label: "Reject", kind: "reject_once" }),
  ] as const satisfies readonly ApprovalOptionFact[],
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
  fresh: boolean;
  tool?: RawPermission["tool"];
}
export function permissions(
  client: Client,
  directory: Directory,
  entry: SessionLookup,
  pending: () => Iterable<PendingPermission>,
) {
  async function replyPermission(
    input: Pick<PermissionReplyInput, "requestID" | "optionId"> & {
      sessionID: string;
      message?: string;
    },
    operation?: NativeRequestOptions["operation"],
    signal = operation?.signal,
    verifySettlement?: boolean,
  ): Promise<void> {
    ids.decode(input.sessionID);
    const reply = permissionDecision(input.optionId);
    const asking = [...pending()].find(({ request }) =>
      request.id === input.requestID && request.sessionID === input.sessionID
    );
    const target = asking?.directory ??
      await directory.resolve(input.sessionID, signal);
    await client.json(
      `/permission/${encodeURIComponent(input.requestID)}/reply`,
      {
        lane: "interactive",
        method: "POST",
        operation,
        signal,
        query: { directory: target },
        body: { reply, message: input.message },
      },
    );
    if (verifySettlement) {
      let offered: RawPermission | undefined;
      try {
        if (!target) throw new Error("Missing pending permission location");
        const rows = await client.json<RawPermission[]>("/permission", {
          lane: "control",
          query: { directory: target },
          signal,
        });
        const tool = asking?.tool;
        offered = rows.find((row) =>
          row.id === input.requestID &&
          ids.encode(row.sessionID) === input.sessionID &&
          (!tool ||
            row.tool?.callID === tool.callID &&
              row.tool?.messageID === tool.messageID)
        );
      } catch (cause) {
        throw new NativeOperationFailure(
          "unknown",
          "permission.unconfirmed",
          cause,
        );
      }
      if (offered) {
        throw new NativeOperationFailure(
          "rejected",
          "permission.still-pending",
          undefined,
          { reason: "The native request is still pending after the reply." },
        );
      }
    }
  }
  return {
    replyPermission,
    contract: {
      list({ id }, { signal }) {
        signal.throwIfAborted();
        ids.decode(id);
        return Promise.resolve({
          items: [...pending()].flatMap(function owned({ request, fresh }) {
            return request.sessionID === id
              ? [permissionFact(request, fresh)]
              : [];
          }),
        });
      },
      async reply(
        { ownerSessionID, requestID, optionId, note, verifySettlement },
        { signal, operation },
      ) {
        const matches = [...pending()].filter(function matches({ request }) {
          return request.id === requestID &&
            (ownerSessionID === undefined ||
              ownerSessionID === request.sessionID);
        });
        const sessionID = ownerSessionID ??
          (matches.length === 1 ? matches[0].request.sessionID : undefined);
        if (!sessionID) {
          throw new HarnessError("permission", "Permission owner unavailable");
        }
        await replyPermission(
          { sessionID, requestID, optionId, message: note },
          operation && {
            signal,
            beforeEffect: function beforeEffect() {
              return operation.beforeEffect();
            },
            wait: function wait<T>(until: Promise<T>) {
              return operation.wait({ until });
            },
          },
          signal,
          verifySettlement,
        );
        return {};
      },
    } satisfies ContractPermissions,
    listPermissions(
      sessionID: string,
      signal?: AbortSignal,
    ): Promise<PermissionRequest[]> {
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
