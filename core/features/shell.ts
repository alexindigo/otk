// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, sessionID, text } from "../ws/params.ts";
import { nativeEffect, nativeExecution } from "../requests/policies.ts";
import { completionReceipt, submissionReceipt } from "./session-receipts.ts";
import { sessionCapability } from "./session-capability.ts";

export function register(rpc: RpcRegistry, standalone?: Harness): void {
  if (!standalone || standalone.capabilities["shell.terminate"]) {
    const receipt = completionReceipt("shell-terminated");
    rpc.register("shell.terminate", {
      legacyCapability: "shell.terminate",
      execution: {
        ...nativeExecution((p: { sessionID: string }) => ({
          sessionID: p.sessionID,
        }), receipt),
        priority: "interrupt",
      },
      params: (p) => ({
        sessionID: sessionID(p)!,
        shellID: text(p, "shellID")!,
      }),
      handler: (ctx, { sessionID, shellID }) => {
        const termination = sessionCapability(
          ctx,
          sessionID,
          "shell.terminate",
        );
        return nativeEffect(ctx, async (operation) => {
          await termination.terminate(sessionID, shellID, operation);
          return null;
        }, receipt);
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
      const capability = sessionCapability(ctx, input.sessionID, "shell");
      return nativeEffect(
        ctx,
        (operation) => capability.shell(input, operation),
        receipt,
      );
    },
  });
}
