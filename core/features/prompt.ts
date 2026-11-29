// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { PromptInput } from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { promptParts } from "./prompt-parts.ts";
import { sessionCapability, unsupported } from "./session-capability.ts";
import {
  metadataReceipt,
  nativeEffect,
  nativeExecution,
} from "../requests/policies.ts";
import {
  completionReceipt,
  promptSelectionReceipt,
  sentPromptReceipt,
} from "./session-receipts.ts";

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (standalone && !standalone.capabilities.prompt) return;
  const sent = sentPromptReceipt,
    interrupted = completionReceipt("interrupt-sent");
  rpc.register("session.prompt", {
    legacyCapability: "prompt",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        sent,
      ),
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
    handler: (ctx, input) => {
      const capability = sessionCapability(ctx, input.sessionID, "prompt");
      return nativeEffect(ctx, async (operation) => {
        return await capability.prompt(input, operation) ?? null;
      }, sent);
    },
  });
  rpc.register("session.abort", {
    legacyCapability: "prompt",
    execution: {
      ...nativeExecution((id: string) => ({ sessionID: id }), interrupted),
      priority: "interrupt",
    },
    params: (p) => sessionID(p)!,
    handler: (ctx, id) => {
      const capability = sessionCapability(ctx, id, "prompt");
      return nativeEffect(ctx, async (operation) => {
        await capability.abort(id, operation);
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
    handler: (ctx, input) => {
      const capability = sessionCapability(ctx, input.sessionID, "prompt");
      const withdraw = capability.withdraw?.bind(capability) ??
        unsupported("session.withdraw");
      return nativeEffect(
        ctx,
        (operation) => withdraw(input.sessionID, input.messageID, operation),
        withdrawal,
      );
    },
  });
}
