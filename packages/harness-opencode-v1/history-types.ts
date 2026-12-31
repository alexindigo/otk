// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptHistoryFact, PromptPartFact } from "@otk/contract";

/** V1 recall carries references instead of inline upload bodies. */
export type HistoryPart =
  & (
    | (Required<Pick<PromptPartFact, "text">> & { kind: "text" })
    | (Required<Pick<PromptPartFact, "name">> & { kind: "agent" })
    | (Required<Pick<PromptPartFact, "path">> & {
      kind: "file";
      source: "path";
      label?: string;
      range?: { start: number; end?: number };
    })
    | (
      & Required<Pick<PromptPartFact, "name" | "mime" | "uri" | "server">>
      & { kind: "file"; source: "resource"; label?: string }
    )
    | (
      & Required<
        Pick<PromptPartFact, "name" | "mime" | "size" | "messageID" | "partID">
      >
      & { kind: "file"; source: "history"; sidecarID?: string }
    )
    | (
      & Required<Pick<PromptPartFact, "name" | "mime" | "dataBase64">>
      & { kind: "file"; source: "upload" }
    )
  )
  & Pick<PromptPartFact, "mention">;

export interface HistoryEntry
  extends Pick<PromptHistoryFact, "input" | "time" | "messageID"> {
  mode: "normal" | "shell";
  parts: HistoryPart[];
}
