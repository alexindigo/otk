// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import type { CommandInput, PromptPart } from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { promptParts, selectionEdits } from "./prompt-parts.ts";
import {
  capability,
  sessionCapability,
  sessionEffect,
} from "./session-capability.ts";
import { nativeExecution, readExecution } from "../requests/policies.ts";
import {
  selectionReceipt,
  skillReceipt,
  submissionReceipt,
} from "./session-receipts.ts";

/** One parser for a command's input, shared by `session.command` and the
 * ledger's command records. */
export function commandInput(p: Record<string, unknown>): CommandInput {
  const model = p.model === undefined ? undefined : object(p.model),
    skill = p.skill === undefined ? undefined : object(p.skill),
    parts = p.parts === undefined ||
        (Array.isArray(p.parts) && p.parts.length === 0)
      ? []
      : promptParts(p.parts);
  if (parts.some((part) => part.kind !== "file")) {
    throw new HarnessError(
      "params",
      "Commands accept file attachments only",
    );
  }
  return {
    sessionID: sessionID(p)!,
    ...(p.messageID === undefined ? {} : { messageID: text(p, "messageID")! }),
    command: text(p, "command")!,
    ...(skill
      ? {
        skill: { name: text(skill, "name")!, id: text(skill, "id", true) },
      }
      : {}),
    arguments: text(p, "arguments", true) ?? "",
    agent: text(p, "agent", true),
    variant: text(p, "variant", true),
    ...selectionEdits(p),
    parts: parts as Extract<PromptPart, { kind: "file" }>[],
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
  if (standalone && !standalone.capabilities.commands) return;
  const receipt = submissionReceipt("command-settled");
  rpc.register("commands.list", {
    legacyCapability: "commands",
    execution: readExecution((id: string) => ({ sessionID: id }), true),
    params: (p) => sessionID(p)!,
    handler: (ctx, id) =>
      sessionCapability(ctx, id, "commands").listCommands(
        id,
        ctx.execution?.signal,
      ),
  });
  rpc.register("session.command", {
    legacyCapability: "commands",
    execution: {
      ...nativeExecution(
        (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
        receipt,
      ),
      checkpoint: (value) =>
        value.kind === skillReceipt.kind
          ? skillReceipt.validate(value)
          : value.kind === selectionReceipt.kind
          ? selectionReceipt.validate(value)
          : receipt.validate(value),
    },
    params: commandInput,
    handler: (ctx, input) => {
      const target = ctx.sessionTarget(input.sessionID);
      const port = capability(target, "commands");
      return sessionEffect(
        ctx,
        target,
        input.sessionID,
        (operation) => port.command(input, operation),
        receipt,
      );
    },
  });
}
