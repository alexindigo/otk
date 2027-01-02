// SPDX-License-Identifier: LGPL-3.0-only
import {
  type OperationContext,
  OperationFailure,
  type PendingReplyCustody,
  type PendingReplyInput,
  type PendingReplyPort,
  type PendingReplyResult,
  type PermissionReplyJournal,
  type PermissionRequest,
  type PermissionsCapability,
  type ReplyResolvedAbsent,
  type RequestReceipts,
} from "@otk/protocol";
import type { RequestRecord } from "@otk/store";
import {
  assertSessionAllowed,
  assertSessionOwned,
  foreignSession,
} from "../index/ownership.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import type {
  RequestExecution,
  RpcExecutionPolicy,
} from "../requests/types.ts";
import {
  metadataReceipt,
  nativeEffect,
  nativeExecution,
} from "../requests/policies.ts";
import {
  NativeReadinessPending,
  withHarnessFailure,
} from "../requests/harness-failure.ts";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { pendingRead } from "./pending-read.ts";
import { receiptTarget } from "./placed-target.ts";
import type { RequestHandles } from "./request-handles.ts";
import { capability } from "./session-capability.ts";
import { completionReceipt } from "./session-receipts.ts";

export function parseReplyCustody(value: unknown): PendingReplyCustody {
  const row = object(value), raw = object(row.identity);
  const tool = raw.tool === undefined ? undefined : object(raw.tool);
  const workspaceID = text(raw, "workspaceID", true);
  const identity = {
    requestID: text(raw, "requestID")!,
    sessionID: sessionID(raw)!,
    directory: text(raw, "directory")!,
    ...(workspaceID === undefined ? {} : { workspaceID }),
    ...(tool &&
      {
        tool: {
          messageID: text(tool, "messageID")!,
          callID: text(tool, "callID")!,
        },
      }),
  };
  if (row.resend !== undefined && row.resend !== true) {
    throw new TypeError("Invalid reply resend fence");
  }
  const route = {
    instance: text(row, "instance")!,
    identity,
    ...(row.resend === true && { resend: true as const }),
  };
  switch (row.method) {
    case "permission.reply": {
      const optionId = row.optionId;
      if (typeof optionId !== "string" || !optionId.length) {
        throw new TypeError("Invalid permission custody");
      }
      const message = text(row, "message", true);
      return {
        ...route,
        method: row.method,
        optionId,
        ...(message === undefined ? {} : { message }),
      };
    }
    case "question.reply":
      if (
        !Array.isArray(row.answers) ||
        row.answers.some((values) =>
          !Array.isArray(values) ||
          values.some((item) => typeof item !== "string")
        )
      ) {
        throw new TypeError("Invalid question custody");
      }
      return {
        ...route,
        method: row.method,
        answers: row.answers as string[][],
      };
    case "question.reject":
      return { ...route, method: row.method };
    default:
      throw new TypeError("Invalid reply custody method");
  }
}

function parseAbsent(value: unknown): ReplyResolvedAbsent {
  const row = object(value);
  if (row.state !== "resolved-absent") {
    throw new TypeError("Invalid absent reply receipt");
  }
  if (row.transcript === undefined) return { state: row.state };
  const evidence = object(row.transcript), outcome = evidence.outcome;
  if (outcome !== "completed" && outcome !== "error") {
    throw new TypeError("Invalid tool outcome");
  }
  return {
    state: row.state,
    transcript: {
      messageID: text(evidence, "messageID")!,
      callID: text(evidence, "callID")!,
      outcome,
    },
  };
}

const pending = metadataReceipt("pending-reply-custody", parseReplyCustody);
const absent = metadataReceipt("pending-reply-absent", parseAbsent);
type Completion = Extract<
  keyof RequestReceipts,
  "permission-replied" | "question-replied" | "question-rejected"
>;
type Scope<P> = RpcExecutionPolicy<P, PendingReplyResult>["scope"];

function replyPort(
  target: SessionTarget,
  method: PendingReplyInput["method"],
): PendingReplyPort<PermissionRequest | true> | undefined {
  return method === "permission.reply"
    ? capability(target, "permissions").pendingReply
    : capability(target, "questions").pendingReply;
}

function restore(record: Readonly<RequestRecord>): PendingReplyCustody {
  const witness = pending.restore(record);
  if (
    witness.method !== record.method ||
    witness.identity.sessionID !== record.scope_session ||
    witness.instance !== record.scope_instance
  ) {
    throw new Error("Reply receipt does not match its admitted scope");
  }
  return witness;
}

export type PendingReplyRecoveryAction =
  | "absent"
  | "replay"
  | "still-pending";

/** Decide custody recovery after a fresh exact native inventory read.
 * Bounded automatic replay (at most once across restart) never becomes a
 * permanent veto when native proves the request is still offered. */
export function classifyPendingReplyRecovery(input: {
  offered: boolean;
  restarted: boolean;
  resent: boolean;
}): PendingReplyRecoveryAction {
  if (!input.offered) return "absent";
  if (input.restarted && !input.resent) return "replay";
  return "still-pending";
}

/** Terminal failure unlocking manual controls when fresh native evidence
 * proves an interrupted reply did not settle the pending ask. */
export function stillPendingReplyFailure(
  method: PendingReplyInput["method"],
): ExecutionFailure {
  const permission = method === "permission.reply";
  return new ExecutionFailure({
    code: permission ? "permission.still-pending" : "question.still-pending",
    retry: "new-intent",
    facts: {
      reason: permission
        ? "The permission is still pending after the interrupted response. Choose your response again."
        : "The question is still pending after the interrupted response. Send your response again.",
    },
  });
}

export function replyCustody<P>(options: {
  scope: Scope<P>;
  completion: Completion;
  capture(
    params: P,
  ): PendingReplyInput & { requestID: string; sessionID?: string };
  handles?: RequestHandles;
  journal?: PermissionReplyJournal;
  unsettle?: (
    input: { sessionID: string; requestID: string },
    operation: OperationContext,
  ) => void;
}) {
  const completion = completionReceipt(options.completion);
  const normal = nativeExecution(options.scope, completion);

  const policy: RpcExecutionPolicy<P, PendingReplyResult> = {
    ...normal,
    reconcileUnknown: true,
    custody(ctx, params) {
      const { instances } = ctx.sessionReads;
      if (!instances) return;
      const { requestID, sessionID, ...input } = options.capture(params);
      const family = input.method === "permission.reply"
        ? "permission"
        : "question";
      const route = options.handles?.route(ctx, family, requestID);
      // A raw handle without a session can only identify on the default harness.
      const target: SessionTarget = sessionID
        ? ctx.sessionTarget(sessionID)
        : route?.sessionAdmission
        ? route
        : { harness: instances.default.harness };
      const instanceID = target.sessionAdmission?.instanceID ??
        instances.default.descriptor.id;
      if (route?.instance && route.instance !== instanceID) foreignSession();
      const port = replyPort(target, input.method);
      if (!port) return; // Injected and independent harnesses retain their non-replayable behavior.
      const identity = port.identify(route?.id ?? requestID);
      const admission = target.sessionAdmission ??
        (identity && ctx.sessionTarget(identity.sessionID).sessionAdmission);
      if (
        !identity || sessionID && identity.sessionID !== sessionID ||
        !admission || admission.instanceID !== instanceID ||
        !admission.owns(identity.sessionID)
      ) {
        throw new OperationFailure(
          "rejected",
          "pending-input.owner",
          undefined,
        );
      }
      return {
        receipt: pending.encode({ ...input, identity, instance: instanceID }),
        sessionID: identity.sessionID,
        instanceID,
      };
    },
    checkpoint(receipt) {
      if (receipt.kind === pending.kind) return pending.validate(receipt);
      if (receipt.kind === absent.kind) return absent.validate(receipt);
      return completion.validate(receipt);
    },
    receipt: (result) =>
      result === null ? completion.encode(null) : absent.encode(result),
    recoverOnStart: (record) =>
      record.receipt_kind === pending.kind ||
      record.receipt_kind === absent.kind,
    async recover(ctx, record, execution) {
      if (record.receipt_kind === absent.kind) {
        return { state: "complete", result: absent.restore(record) };
      }
      if (record.receipt_kind !== pending.kind) {
        return normal.recover(ctx, record, execution);
      }
      const witness = restore(record);
      const runtime = ctx.sessionReads.instances?.get(witness.instance);
      if (!runtime) {
        throw new OperationFailure(
          "rejected",
          "instance.unavailable",
          undefined,
        );
      }
      const requireReady = () => {
        execution.signal.throwIfAborted();
        const failure = runtime.nativeUnavailable();
        if (failure) throw failure;
        if (!runtime.nativeReady) {
          throw new NativeReadinessPending(witness.instance);
        }
      };
      requireReady();
      const target = receiptTarget(ctx, record);
      const admission = target.sessionAdmission;
      if (!admission) foreignSession();
      assertSessionAllowed(admission, witness.identity.sessionID);
      const generation = runtime.providerGeneration;
      let fenced = false;
      let release: (() => void) | undefined;
      const recovery: RequestExecution = {
        ...execution,
        requireNativeReady: requireReady,
        async beforeEffect() {
          if (fenced) return;
          const recheck = () => {
            requireReady();
            if (runtime.providerGeneration !== generation) foreignSession();
            assertSessionOwned(admission, witness.identity.sessionID);
          };
          recheck();
          if (!execution.claimPendingReplyRecovery) {
            throw new Error("Missing pending reply recovery fence");
          }
          await execution.claimPendingReplyRecovery(witness);
          recheck();
          fenced = true;
          if (runtime.container) {
            release = runtime.trackNativeEffect(
              crypto.randomUUID(),
              witness.identity.sessionID,
            );
          }
        },
      };
      try {
        return await withHarnessFailure(witness.instance, async () => {
          const bound = { ...ctx, execution: recovery };
          const port = replyPort(target, witness.method);
          if (!port) {
            throw new OperationFailure(
              "rejected",
              "instance.unavailable",
              undefined,
            );
          }
          const offered = await pendingRead(
            bound,
            target,
            (signal) => port.current(witness.identity, signal),
            true,
          );
          const action = classifyPendingReplyRecovery({
            offered: !!offered,
            restarted: !!execution.restarted,
            resent: !!witness.resend,
          });
          if (action === "absent") {
            return {
              state: "complete" as const,
              result: await resolvedAbsent(bound, target, port, witness),
            };
          }
          if (action === "still-pending") {
            if (witness.method === "permission.reply") {
              options.unsettle?.(
                {
                  sessionID: witness.identity.sessionID,
                  requestID: witness.identity.requestID,
                },
                recovery,
              );
            }
            throw stillPendingReplyFailure(witness.method);
          }
          return {
            state: "complete" as const,
            result: await send(bound, target, witness, offered!, true),
          };
        });
      } finally {
        release?.();
      }
    },
  };

  async function send(
    ctx: RpcContext,
    target: SessionTarget,
    witness: PendingReplyCustody,
    offered: PermissionRequest | true,
    resending: boolean,
  ) {
    const { requestID, sessionID } = witness.identity;
    if (resending && witness.method === "permission.reply" && options.journal) {
      if (offered === true) throw new Error("Missing permission offer");
      // The journal checks exact custody before it invokes the recovery fence.
      await options.journal(
        {
          requestID,
          sessionID,
          optionId: witness.optionId,
          message: witness.message,
        },
        ctx.execution,
        offered,
        { resending },
      );
      await ctx.execution?.checkpoint(completion.kind, completion.encode(null));
      return null;
    }
    return await nativeEffect(ctx, async (operation) => {
      if (witness.method === "permission.reply") {
        if (offered === true) throw new Error("Missing permission offer");
        const input = {
          requestID,
          sessionID,
          optionId: witness.optionId,
          message: witness.message,
        };
        await (options.journal
          ? options.journal(input, operation, offered, { resending })
          : capability(target, "permissions").replyPermission(
            input,
            operation,
          ));
      } else {
        await capability(target, "questions").answerQuestion(
          requestID,
          witness.method === "question.reply" ? witness.answers : undefined,
          operation,
        );
      }
      return null;
    }, completion);
  }

  return {
    policy,
    async admitted(
      ctx: RpcContext,
    ): Promise<{ result: PendingReplyResult } | undefined> {
      const record = ctx.execution?.admittedCustody;
      if (record?.receipt_kind !== pending.kind) return;
      const witness = restore(record);
      const target = receiptTarget(ctx, record);
      await ctx.execution?.requireNativeReady?.(target);
      if (witness.method === "permission.reply") {
        const port = capability(target, "permissions").pendingReply!;
        const offered = observedPermission(port, witness.identity);
        if (!offered) {
          throw new OperationFailure(
            "rejected",
            "permission.inventory-changed",
            undefined,
          );
        }
        return { result: await send(ctx, target, witness, offered, false) };
      }
      const port = capability(target, "questions").pendingReply!;
      const offered = await pendingRead(
        ctx,
        target,
        (signal) => port.current(witness.identity, signal),
        true,
      );
      return {
        result: offered
          ? await send(ctx, target, witness, offered, false)
          : await resolvedAbsent(ctx, target, port, witness),
      };
    },
  };
}

function observedPermission(
  port: NonNullable<PermissionsCapability["pendingReply"]>,
  identity: PendingReplyCustody["identity"],
): PermissionRequest | undefined {
  return port.observed(identity);
}

async function resolvedAbsent(
  ctx: RpcContext,
  target: SessionTarget,
  port: PendingReplyPort<unknown>,
  witness: PendingReplyCustody,
): Promise<ReplyResolvedAbsent> {
  const { tool } = witness.identity;
  let outcome;
  if (tool) {
    try {
      outcome = await pendingRead(
        ctx,
        target,
        (signal) => port.terminal(witness.identity, signal),
        true,
      );
    } catch (cause) {
      // Missing native transcript evidence is not a failed answer. Do not
      // turn disconnected reads into evidence of an unknown outcome either.
      if (
        !(cause instanceof OperationFailure && cause.outcome === "rejected")
      ) throw cause;
    }
  }
  const result: ReplyResolvedAbsent = {
    state: "resolved-absent",
    ...(tool && outcome ? { transcript: { ...tool, outcome } } : {}),
  };
  await ctx.execution?.checkpoint(absent.kind, absent.encode(result));
  return result;
}
