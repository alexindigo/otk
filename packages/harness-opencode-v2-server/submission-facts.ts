// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CommandsRunInput,
  PromptPartInput,
  PromptWithdrawResult,
  SubmissionFact,
} from "@otk/contract";
import type { SelectionRequest } from "./selection-plan.ts";

type PartFields<Names extends keyof PromptPartInput> = Required<
  Pick<PromptPartInput, Names>
>;
type FileFields<Names extends keyof PromptPartInput> = PartFields<Names> & {
  kind: "file";
};
type PromptFile =
  | (FileFields<"name" | "mime" | "dataBase64"> & { source: "upload" })
  | (FileFields<"path"> & Pick<PromptPartInput, "label" | "range"> & {
    source: "path";
  })
  | (
    & FileFields<"name" | "mime" | "uri" | "server">
    & Pick<PromptPartInput, "label">
    & { source: "resource" }
  )
  | (
    & FileFields<"name" | "mime" | "size">
    & Pick<PromptPartInput, "sidecarID">
    & {
      source: "history";
      messageID: string;
      partID: string;
    }
  );
export type PromptPart =
  & (
    | (PartFields<"text"> & { kind: "text" })
    | (PartFields<"name"> & { kind: "agent" })
    | PromptFile
  )
  & Pick<PromptPartInput, "mention">;

interface NativeSubmission extends SelectionRequest {
  sessionID: string;
  messageID?: string;
}

export interface PromptInput extends NativeSubmission {
  parts: PromptPart[];
  mode: "normal" | "shell";
  delivery?: "queue" | "steer" | "idle";
}

export interface CommandInput
  extends
    NativeSubmission,
    Pick<CommandsRunInput, "command" | "arguments" | "skill"> {
  parts?: Extract<PromptPart, { kind: "file" }>[];
}

export type AheadKind = "notification" | "prompt" | "control";
export type PromptReceipt =
  & Omit<
    SubmissionFact,
    "correlation" | "message" | "ahead" | "delivery" | "state"
  >
  & {
    messageID: string;
    state: "accepted" | "queued" | "started";
    delivery?: "queue" | "steer";
    ahead?: readonly AheadKind[];
  };

export interface PromptBlocked {
  state: "blocked";
  messageID: string;
  blocker: "selection-needs-idle";
}

export type PromptEvidence =
  | { state: "present"; receipt: PromptReceipt }
  | { state: "absent" | "unsupported" | "unavailable" };

export interface WithdrawReceipt extends PromptWithdrawResult {
  state: "withdrawn" | "started" | "absent" | "unconfirmed";
}

/** Queue admits earlier entries and later steers ahead of the selected item. */
export function nativeAhead(
  items: readonly {
    id: string;
    kind: AheadKind;
    delivery?: "queue" | "steer";
  }[],
  messageID: string,
): readonly AheadKind[] | undefined {
  const index = items.findIndex((item) => item.id === messageID);
  if (index < 0) return;
  const self = items[index];
  return items.flatMap((item, position) =>
    position === index ||
      position > index &&
        !(self.delivery === "queue" && item.delivery === "steer")
      ? []
      : [item.kind]
  );
}
