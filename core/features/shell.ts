// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import {
  isCancellation,
  OperationFailure,
  type ShellInput,
  type ShellStopResult,
} from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { mappedReceipt, nativeExecution } from "../requests/policies.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import type { RequestExecution, RequestRecovery } from "../requests/types.ts";
import { submissionReceipt } from "./session-receipts.ts";
import {
  capability,
  recoveryTarget,
  sessionEffect,
} from "./session-capability.ts";
import { shellEnded } from "../index/supervision.ts";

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

async function nativeShellAbsent(
  target: SessionTarget,
  sessionID: string,
  shellID: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (target.sessionAdmission?.owns(sessionID) === false) return false;
  try {
    const owner = await target.harness.capabilities["shell.terminate"]
      ?.lookupOwner?.(sessionID, shellID, signal);
    signal.throwIfAborted();
    return owner === "absent" &&
      target.sessionAdmission?.owns(sessionID) !== false;
  } catch (cause) {
    signal.throwIfAborted();
    if (isCancellation(cause)) throw cause;
    return false;
  }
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
  if (
    target.sessionAdmission?.owns(sessionID) !== false &&
    shellEnded(ctx.sessionMetadata?.(sessionID), shellID, false)
  ) {
    return { state: "complete", result: alreadyEnded };
  }
  if (await nativeShellAbsent(target, sessionID, shellID, execution.signal)) {
    return { state: "complete", result: alreadyEnded };
  }
  unknownShellStop();
}

/** One parser for a shell command's input, shared by `session.shell` and
 * the ledger's shell records. */
export function shellInput(p: Record<string, unknown>): ShellInput {
  const model = p.model === undefined ? undefined : object(p.model);
  return {
    sessionID: sessionID(p)!,
    ...(p.messageID === undefined ? {} : { messageID: text(p, "messageID")! }),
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
          shellEnded(ctx.sessionMetadata?.(sessionID), shellID, true)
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
    params: shellInput,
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
