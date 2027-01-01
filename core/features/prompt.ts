// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import {
  ascendingID,
  OperationFailure,
  type PromptBlocked,
  type PromptInput,
  type PromptReceipt,
  type WithdrawReceipt,
} from "@otk/protocol";

/** A direct prompt has no ledger to hold it: a no-admission blocker is its
 * terminal refusal, which its requesting owner reports once (addendum 4). */
export function directReceipt(
  receipt: PromptReceipt | PromptBlocked | void,
): PromptReceipt | null {
  if (!receipt) return null;
  if (receipt.state !== "blocked") return receipt;
  throw new OperationFailure(
    "rejected",
    "session.busy",
    new Error(
      receipt.blocker === "selection-needs-idle"
        ? "The session is busy, so its model or agent cannot change yet."
        : "The session is busy with a reply.",
    ),
  );
}
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { promptParts, selectionEdits } from "./prompt-parts.ts";
import { recoverPrompt } from "./prompt-recovery.ts";
import {
  capability,
  sessionEffect,
  unsupported,
} from "./session-capability.ts";
import { metadataReceipt, nativeExecution } from "../requests/policies.ts";
import {
  completionReceipt,
  promptSelectionReceipt,
  sentPromptReceipt,
} from "./session-receipts.ts";

export interface StopOutboxHooks {
  beginStop(sessionID: string, pendingMessageIDs?: readonly string[]): void;
  stopPending(
    sessionID: string,
    pendingMessageIDs?: readonly string[],
  ): Promise<void>;
  sweepPendingAfterAbort(sessionID: string): Promise<void>;
  finishStop(sessionID: string): void;
  recordNativeWithdrawal?(
    sessionID: string,
    messageID: string,
    receipt: WithdrawReceipt,
  ): void;
}

export function parsePendingMessageIDs(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.some((id) =>
      typeof id !== "string" || !/^msg_[a-zA-Z0-9]{20,40}$/.test(id)
    )
  ) {
    throw new HarnessError("params", "Invalid pending prompt identities");
  }
  return [...new Set(value)];
}

export function register(
  rpc: RpcRegistry,
  standalone?: Harness,
  stopOutbox?: ((sessionID: string) => void | Promise<void>) | StopOutboxHooks,
): void {
  if (standalone && !standalone.capabilities.prompt) return;
  const sent = sentPromptReceipt,
    interrupted = completionReceipt("interrupt-sent");
  rpc.register("session.prompt", {
    legacyCapability: "prompt",
    execution: {
      ...nativeExecution(
        (p: PromptInput) => ({
          sessionID: p.sessionID,
          resource: p.messageID ?? ascendingID("msg"),
        }),
        sent,
      ),
      recover: recoverPrompt,
      reconcileUnknown: true,
      checkpoint: (receipt) =>
        receipt.kind === promptSelectionReceipt.kind
          ? promptSelectionReceipt.validate(receipt)
          : sent.validate(receipt),
    },
    params(p): PromptInput {
      const parts = promptParts(p.parts);
      if (p.mode !== "normal") {
        throw new HarnessError("params", "Expected normal prompt mode");
      }
      const input: PromptInput = {
        sessionID: sessionID(p)!,
        messageID: text(p, "messageID", true),
        parts,
        mode: "normal",
        agent: text(p, "agent", true),
        variant: text(p, "variant", true),
        ...selectionEdits(p),
      };
      if (p.delivery !== undefined) {
        if (
          p.delivery !== "queue" && p.delivery !== "steer" &&
          p.delivery !== "idle"
        ) {
          throw new HarnessError("params", "Invalid prompt delivery mode");
        }
        input.delivery = p.delivery;
      }
      if (
        input.messageID && !/^msg_[a-zA-Z0-9]{20,40}$/.test(input.messageID)
      ) {
        throw new HarnessError("params", "Invalid prompt message identity");
      }
      if (p.model !== undefined) {
        const model = object(p.model);
        input.model = {
          provider: text(model, "provider")!,
          model: text(model, "model")!,
        };
      }
      return input;
    },
    handler: async (ctx, input) => {
      rpc.notifySessionActivity(
        "session.prompt",
        input.sessionID,
        input.messageID,
      );
      const target = ctx.prepareSessionTarget
        ? await ctx.prepareSessionTarget(input.sessionID, ctx.execution)
        : ctx.sessionTarget(input.sessionID);
      const port = capability(target, "prompt");
      const owner = target.sessionAdmission?.instanceID;
      if (owner) await ctx.execution?.pinInstance?.(owner);
      const messageID = ctx.execution?.resourceID ?? input.messageID;
      return sessionEffect(ctx, target, input.sessionID, async (operation) => {
        return directReceipt(
          await port.prompt({ ...input, messageID }, operation),
        );
      }, sent);
    },
  });
  rpc.register("session.abort", {
    legacyCapability: "prompt",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        interrupted,
      ),
      priority: "interrupt",
    },
    params: (p) => {
      const pendingMessageIDs = parsePendingMessageIDs(p.pendingMessageIDs);
      return {
        sessionID: sessionID(p)!,
        recoverOutbox: p.recoverOutbox === true,
        ...(pendingMessageIDs?.length ? { pendingMessageIDs } : {}),
      };
    },
    handler: (ctx, { sessionID: id, recoverOutbox, pendingMessageIDs }) => {
      rpc.notifySessionActivity("session.abort", id);
      const target = ctx.sessionTarget(id);
      const port = capability(target, "prompt");
      return sessionEffect(ctx, target, id, async (operation) => {
        const wait = <T>(work: Promise<T>) => operation?.wait?.(work) ?? work;
        if (recoverOutbox && stopOutbox) {
          if (typeof stopOutbox === "function") {
            await wait(Promise.resolve(stopOutbox(id)));
            await port.abort(id, operation);
          } else {
            stopOutbox.beginStop(id, pendingMessageIDs);
            try {
              await wait(stopOutbox.stopPending(id, pendingMessageIDs));
              await port.abort(id, operation);
              await wait(stopOutbox.sweepPendingAfterAbort(id));
            } finally {
              stopOutbox.finishStop(id);
            }
          }
        } else {
          await port.abort(id, operation);
        }
        return null;
      }, interrupted);
    },
  });
  const withdrawal = metadataReceipt("prompt-withdrawal", (value) => {
    const { state } = object(value);
    if (
      state !== "withdrawn" && state !== "started" && state !== "absent" &&
      state !== "unconfirmed"
    ) {
      throw new TypeError("Invalid withdrawal receipt");
    }
    return { state };
  });
  rpc.register("session.withdraw", {
    legacyCapability: "prompt",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        withdrawal,
      ),
      priority: "interrupt",
    },
    params: (p) => ({
      sessionID: sessionID(p)!,
      messageID: text(p, "messageID")!,
    }),
    handler: async (ctx, input) => {
      const target = ctx.sessionTarget(input.sessionID);
      const port = capability(target, "prompt");
      const withdraw = port.withdraw?.bind(port) ??
        unsupported("session.withdraw");
      const receipt = await sessionEffect(
        ctx,
        target,
        input.sessionID,
        (operation) => withdraw(input.sessionID, input.messageID, operation),
        withdrawal,
      );
      if (stopOutbox && typeof stopOutbox !== "function") {
        stopOutbox.recordNativeWithdrawal?.(
          input.sessionID,
          input.messageID,
          receipt,
        );
      }
      return receipt;
    },
  });
}
