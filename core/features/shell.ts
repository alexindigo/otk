// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import {
  type IndexMetadata,
  OperationFailure,
  type ShellStopResult,
} from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { mappedReceipt, nativeExecution } from "../requests/policies.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import { RoutedHarnessFailure } from "../requests/harness-failure.ts";
import type { RequestExecution, RequestRecovery } from "../requests/types.ts";
import { submissionReceipt } from "./session-receipts.ts";
import { capability, recoveryTarget, sessionEffect } from "./session-capability.ts";

const alreadyEnded: ShellStopResult = { state: "already-ended" };
const shellStopReceipt = mappedReceipt(
  "shell-terminated",
  (value) => {
    const receipt = object(value);
    const state = receipt.state ?? "stopped";
    if (
      receipt.completed !== true ||
      state !== "stopped" && state !== "already-ended"
    ) {
      throw new TypeError("Invalid shell stop receipt");
    }
    return { completed: true, state };
  },
  (result: ShellStopResult) => ({ completed: true, state: result.state }),
  (receipt) => ({ state: receipt.state ?? "stopped" }),
);

/** Only a complete current inventory proves absence. The exact key, not any
 * session-level busy bit, says whether this shell can still be running. */
function shellEnded(
  entry: IndexMetadata | undefined,
  shellID: string,
): boolean {
  const work = entry?.activity?.work;
  return entry?.activityAuthority === "current" && !entry.deleted &&
    work?.fresh === true && work.shellsComplete === true &&
    !work.keys.includes(shellID);
}

function unknownShellStop(): never {
  throw new ExecutionFailure({
    code: "native.unknown",
    retry: "none",
    facts: {
      outcome: "unknown",
      reason: "Could not confirm the shell stop. It was not repeated.",
    },
  });
}

function legacyShellStop(record: Readonly<RequestRecord>): boolean {
  return !record.scope_resource;
}

async function recoverShellStop(
  ctx: RpcContext,
  record: Readonly<RequestRecord>,
  execution: RequestExecution,
): Promise<RequestRecovery<ShellStopResult>> {
  const shellID = record.scope_resource, sessionID = record.scope_session;
  if (
    record.receipt_kind === shellStopReceipt.kind &&
    (record.state === "succeeded" || shellID && sessionID)
  ) {
    return { state: "complete", result: shellStopReceipt.restore(record) };
  }
  if (!shellID || !sessionID) unknownShellStop();
  const target = recoveryTarget(ctx, record);
  const instance = target.sessionAdmission?.instanceID;
  if (record.scope_instance && record.scope_instance !== instance) {
    unknownShellStop();
  }
  const ended = () => target.sessionAdmission?.owns(sessionID) !== false &&
    shellEnded(ctx.sessionMetadata?.(sessionID), shellID);
  if (ended()) return { state: "complete", result: alreadyEnded };
  if (
    instance &&
    ctx.sessionReads.instances?.get(instance)?.connectionState !== "connected"
  ) {
    throw new RoutedHarnessFailure(
      instance,
      new OperationFailure("unavailable", "native.unavailable", undefined),
    );
  }
  // A cold session need not have a browser row. Hydrate only this owner.
  await target.harness.core.hydrate?.([sessionID], execution.signal);
  if (ended()) return { state: "complete", result: alreadyEnded };
  unknownShellStop();
}

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (!standalone || standalone.capabilities["shell.terminate"]) {
    rpc.register("shell.terminate", {
      legacyCapability: "shell.terminate",
      execution: {
        ...nativeExecution((p: { sessionID: string; shellID: string }) => ({
          sessionID: p.sessionID,
          resource: p.shellID,
        }), shellStopReceipt),
        priority: "interrupt",
        reconcileUnknown: true,
        recoverOnStart: legacyShellStop,
        recover: recoverShellStop,
      },
      params: (p) => ({
        sessionID: sessionID(p)!,
        shellID: text(p, "shellID")!,
      }),
      handler: async (
        ctx,
        { sessionID, shellID },
      ): Promise<ShellStopResult> => {
        const target = ctx.sessionTarget(sessionID);
        const termination = capability(target, "shell.terminate");
        if (
          target.sessionAdmission?.owns(sessionID) !== false &&
          shellEnded(ctx.sessionMetadata?.(sessionID), shellID)
        ) return alreadyEnded;
        return await sessionEffect(
          ctx,
          target,
          sessionID,
          async (operation) => {
            try {
              await termination.terminate(sessionID, shellID, operation);
              return { state: "stopped" };
            } catch (cause) {
              if (
                cause instanceof OperationFailure &&
                cause.outcome === "rejected" &&
                cause.code === "shell-not-running"
              ) return alreadyEnded;
              throw cause;
            }
          },
          shellStopReceipt,
        );
      },
    });
  }
  if (standalone && !standalone.capabilities.shell) return;
  const receipt = submissionReceipt("shell-settled");
  rpc.register("session.shell", {
    legacyCapability: "shell",
    execution: nativeExecution(
      (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
      receipt,
    ),
    params(p) {
      const model = p.model === undefined ? undefined : object(p.model);
      return {
        sessionID: sessionID(p)!,
        ...(p.messageID === undefined
          ? {}
          : { messageID: text(p, "messageID")! }),
        command: text(p, "command")!,
        agent: text(p, "agent", true),
        ...(model
          ? {
            model: {
              provider: text(model, "provider")!,
              model: text(model, "model")!,
            },
          }
          : {}),
      };
    },
    handler: (ctx, input) => {
      const target = ctx.sessionTarget(input.sessionID);
      const port = capability(target, "shell");
      return sessionEffect(
        ctx,
        target,
        input.sessionID,
        (operation) => port.shell(input, operation),
        receipt,
      );
    },
  });
}
