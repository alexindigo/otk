// SPDX-License-Identifier: LGPL-3.0-only
import type { OperationContext } from "./requests.ts";
import type { PermissionRequest } from "./content.ts";

export interface ReplyToolSource {
  messageID: string;
  callID: string;
}
export interface PendingReplyIdentity {
  requestID: string;
  sessionID: string;
  directory: string;
  workspaceID?: string;
  tool?: ReplyToolSource;
}
export function samePendingReply(
  left: PendingReplyIdentity,
  right: PendingReplyIdentity,
): boolean {
  return left.requestID === right.requestID &&
    left.sessionID === right.sessionID && left.directory === right.directory &&
    left.workspaceID === right.workspaceID &&
    left.tool?.callID === right.tool?.callID &&
    left.tool?.messageID === right.tool?.messageID;
}
export interface PendingReplyPort<T = true> {
  /** Already observed identity, usable for custody but not proof of presence. */
  identify(requestID: string): PendingReplyIdentity | undefined;
  /** Fresh exact inventory at the captured native route. */
  current(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  terminal(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<ReplyToolOutcome | undefined>;
}
export type ReplyToolOutcome = "completed" | "error";
export type PendingReplyInput =
  | {
    method: "permission.reply";
    optionId: string;
    message?: string;
  }
  | { method: "question.reply"; answers: string[][] }
  | { method: "question.reject" }
  | { method: "form.reply"; answer: import("./forms.ts").FormAnswer }
  | { method: "form.cancel"; message?: string };
export type PendingReplyCustody = PendingReplyInput & {
  identity: PendingReplyIdentity;
  instance: string;
  resend?: true;
};
export interface ReplyResolvedAbsent {
  state: "resolved-absent";
  transcript?: ReplyToolSource & { outcome: ReplyToolOutcome };
}
export type PendingReplyResult = null | ReplyResolvedAbsent;
export type PermissionReplyJournal = (
  input: import("./rpc.ts").PermissionReply,
  operation?: OperationContext,
  request?: PermissionRequest,
  custody?: { resending: boolean },
) => Promise<void>;
