// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { assertUncontestedRecovery } from "../requests/policies.ts";
import {
  boundaryIntent,
  boundaryReceipt,
  requireSessionSource,
} from "./session-receipts.ts";
import {
  capability,
  recoveryTarget,
  sessionEffect,
} from "./session-capability.ts";
import {
  type ContentSession,
  type OperationContext,
  OperationFailure,
  type RequestReceipts,
} from "@otk/protocol";
import type { RpcExecutionPolicy } from "../requests/types.ts";

/** True only for a typed, definitively-not-applied session.busy rejection. */
export function isSessionBusyFailure(cause: unknown): boolean {
  return cause instanceof OperationFailure &&
    cause.outcome === "rejected" &&
    cause.code === "session.busy";
}

/** Retry a definitively-not-applied busy boundary action after native idle. */
export async function retryBoundaryOnBusy<T>(
  run: (operation?: OperationContext) => Promise<T>,
  waitIdle: ((signal?: AbortSignal) => Promise<void>) | undefined,
  operation?: OperationContext,
): Promise<T> {
  for (;;) {
    operation?.signal.throwIfAborted();
    try {
      return await run(operation);
    } catch (cause) {
      if (!waitIdle || !isSessionBusyFailure(cause)) throw cause;
      const waiting = waitIdle(operation?.signal);
      await (operation?.wait ? operation.wait(waiting) : waiting);
    }
  }
}

type Mode = RequestReceipts["session-boundary"]["mode"];
function boundaryMode(
  harness: Harness,
  name: "revert" | "revertCode" | "restore",
): Mode {
  return name === "revertCode"
    ? "code"
    : !harness.capabilities.revertCode
    ? undefined
    : name === "revert"
    ? "messages"
    : "restore";
}
function execution<P extends { sessionID: string }>(
  name: "revert" | "revertCode" | "restore",
): RpcExecutionPolicy<
  P,
  ContentSession
> {
  return {
    kind: "native",
    scope: (p) => ({ sessionID: p.sessionID, resource: "boundary" }),
    receipt: (session, record) => {
      if (!record) return undefined;
      const checkpoint = record.receipt_kind === boundaryReceipt.kind
        ? boundaryReceipt
        : boundaryIntent;
      return receipt(checkpoint.restore(record).mode).encode(session);
    },
    checkpoint: (receipt) =>
      receipt.kind === boundaryIntent.kind
        ? boundaryIntent.validate(receipt)
        : boundaryReceipt.validate(receipt),
    recover: async (ctx, record, operation) => {
      const complete = record.receipt_kind === boundaryReceipt.kind;
      if (complete || record.receipt_kind === boundaryIntent.kind) {
        if (!complete) assertUncontestedRecovery(ctx, record);
        const expected = (complete ? boundaryReceipt : boundaryIntent).restore(
          record,
        );
        const target = recoveryTarget(ctx, record, expected.sessionID);
        const harness = target.harness;
        const restore = harness.capabilities.restore;
        const current = await ctx.sessionReads.for(target).getSession(
          expected.sessionID,
          operation.signal,
        );
        requireSessionSource(target, expected.sessionID);
        if (!complete) assertUncontestedRecovery(ctx, record);
        if (
          !complete && name === "restore" && expected.mode === "restore" &&
          expected.after !== undefined &&
          !current.revert && restore?.settle
        ) {
          const result = await restore.settle(
            expected.sessionID,
            expected.after,
            operation,
          );
          requireSessionSource(target, expected.sessionID);
          assertUncontestedRecovery(ctx, record);
          return { state: "complete", result };
        }
        if (
          complete ||
          !boundaryMode(harness, name) && !expected.mode &&
            (current.revert?.boundaryID ?? null) === expected.messageID
        ) return { state: "complete", result: current };
      }
      return {
        state: "pending",
        progress: { phase: "reconciling", code: "checking-outcome" },
      };
    },
  };
}
const receipt = (mode?: Mode) => ({
  kind: boundaryReceipt.kind,
  validate: boundaryReceipt.validate,
  encode: (session: ContentSession) =>
    boundaryReceipt.encode({
      sessionID: session.id,
      messageID: session.revert?.boundaryID ?? null,
      ...(mode ? { mode } : {}),
    }),
  restore: () => {
    throw new Error("Boundary results use their authoritative reader");
  },
});

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  for (
    const [method, name] of [
      ["session.revert", "revert"],
      ["session.revertCode", "revertCode"],
    ] as const
  ) {
    if (standalone && !standalone.capabilities[name]) continue;
    rpc.register(method, {
      legacyCapability: name,
      execution: execution(name),
      params: (p) => ({
        sessionID: sessionID(p)!,
        messageID: text(p, "messageID")!,
      }),
      handler: async (ctx, p) => {
        const target = ctx.sessionTarget(p.sessionID);
        const port = capability(target, name);
        const mode = boundaryMode(target.harness, name);
        await ctx.execution?.checkpoint(
          boundaryIntent.kind,
          boundaryIntent.encode({ ...p, ...(mode ? { mode } : {}) }),
        );
        return await sessionEffect(
          ctx,
          target,
          p.sessionID,
          (operation) =>
            retryBoundaryOnBusy(
              (op) => port.revert(p.sessionID, p.messageID, op),
              port.waitIdle
                ? (signal) => port.waitIdle!(p.sessionID, signal)
                : undefined,
              operation,
            ),
          receipt(mode),
        );
      },
    });
  }
  if (!standalone || standalone.capabilities.restore) {
    rpc.register("session.restore", {
      legacyCapability: "restore",
      execution: execution("restore"),
      params: (p) => ({ sessionID: sessionID(p)! }),
      handler: async (ctx, p) => {
        const target = ctx.sessionTarget(p.sessionID);
        const restore = capability(target, "restore");
        const mode = boundaryMode(target.harness, "restore");
        await ctx.execution?.checkpoint(
          boundaryIntent.kind,
          boundaryIntent.encode({
            sessionID: p.sessionID,
            messageID: null,
            ...(mode ? { mode } : {}),
          }),
        );
        return await sessionEffect(
          ctx,
          target,
          p.sessionID,
          (operation) =>
            retryBoundaryOnBusy(
              (op) => restore.restore(p.sessionID, op),
              restore.waitIdle
                ? (signal) => restore.waitIdle!(p.sessionID, signal)
                : undefined,
              operation,
            ),
          receipt(mode),
        );
      },
    });
  }
}
