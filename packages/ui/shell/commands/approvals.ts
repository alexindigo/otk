// SPDX-License-Identifier: LGPL-3.0-only
import type { ApprovalModel, CommandHub } from "@otk/client";
import type { SessionContextTarget } from "../../features/session-context.ts";

export interface ApprovalCommandTarget {
  model: ApprovalModel;
  sessionID: string;
  connected: boolean;
}
type ApprovalCommandInput = Partial<SessionContextTarget> & {
  choice?: boolean | null;
};
const sessionTarget = (input?: ApprovalCommandInput) =>
  input?.sessionID && input.sidecarId
    ? input as SessionContextTarget
    : undefined;
/** Capture the invocation target once; a late RPC never toggles another session. */
export function registerApprovalCommands(commands: CommandHub, ports: {
  current(input?: SessionContextTarget): ApprovalCommandTarget | undefined;
  beforeEnable(target: ApprovalCommandTarget): boolean | Promise<boolean>;
}): () => void {
  return commands.register({
    id: "permission.auto",
    arguments: { type: "object", optional: true },
    title: "Toggle session auto-approve",
    category: "Attention",
    context: {
      kind: "session",
      title: (input: SessionContextTarget) => {
        const target = ports.current(input);
        return target?.model.owner(target.sessionID)
          ? "Turn auto-approve off"
          : "Turn auto-approve on";
      },
      order: 30,
    },
    enabled: (_ctx, input?: ApprovalCommandInput) => {
      const target = ports.current(sessionTarget(input));
      return !!target?.connected && target.model.state.ready;
    },
    async run(_ctx, input?: ApprovalCommandInput) {
      const target = ports.current(sessionTarget(input));
      if (!target?.connected) {
        throw new Error("Session approvals are unavailable");
      }
      const enabled = input?.choice !== undefined
        ? input.choice
        : !(target.model.policy(target.sessionID).requested?.on ??
          target.model.owner(target.sessionID));
      if (enabled !== false) {
        const consent = ports.beforeEnable(target);
        if (!(typeof consent === "boolean" ? consent : await consent)) return;
      }
      target.model.setAuto(target.sessionID, enabled);
    },
  });
}
