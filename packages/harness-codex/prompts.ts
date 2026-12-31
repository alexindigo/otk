// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PromptPartInput,
  PromptSendInput,
  SelectionFact,
} from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import type { ObjectValue } from "./values.ts";

const imageTypes = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const imageNames = /\.(?:gif|jpe?g|png|webp)$/i;

function textInput(value: string): ObjectValue {
  return { type: "text", text: value, text_elements: [] };
}

/** OTK's prompt as Codex input. Nothing the user attached is dropped. */
export function promptInput(parts: readonly PromptPartInput[]): ObjectValue[] {
  const written = parts.map((part) => part.kind === "text" ? part.text : "")
    .join("\n");
  const input = parts.flatMap((part): ObjectValue[] => {
    if (part.kind === "text" && part.text !== undefined) {
      return part.text ? [textInput(part.text)] : [];
    }
    if (part.kind === "file" && part.source === "upload") {
      const mime = part.mime?.split(";", 1)[0].trim().toLowerCase() ?? "";
      if (imageTypes.has(mime) && part.dataBase64) {
        return [{
          type: "image",
          url: `data:${mime};base64,${part.dataBase64}`,
        }];
      }
      throw new AdapterFailure(
        "unsupported",
        "Codex accepts GIF, JPEG, PNG and WebP images here.",
      );
    }
    if (part.kind === "file" && part.source === "path" && part.path) {
      if (imageNames.test(part.path) && !part.range) {
        return [{ type: "localImage", path: part.path }];
      }
      const { range } = part;
      const lines = range ? `, lines ${range.start}-${range.end ?? "end"}` : "";
      return written.includes(part.path) && !range
        ? []
        : [textInput(`Attached file: ${part.path}${lines}`)];
    }
    throw new AdapterFailure(
      "unsupported",
      "Codex cannot take this attachment.",
    );
  });
  if (!input.length) {
    throw new AdapterFailure("params", "The prompt is empty.");
  }
  return input;
}

type Choice = Pick<PromptSendInput, "selection" | "selectionEdits">;

/** The settings this prompt changes, compared with what is in effect.
 * Sandbox and approval policy are never among them. */
export function selectionChange(
  { selection, selectionEdits: edits }: Choice,
  current: SelectionFact,
): { model?: string; effort?: string } {
  const named = (field: "model" | "variant") => !edits || edits.includes(field);
  const model = named("model") ? selection?.model : undefined;
  const effort = named("variant") ? selection?.variant : undefined;
  const provider = current.model?.provider;
  if (model?.provider && provider && model.provider !== provider) {
    throw new AdapterFailure(
      "unsupported",
      "Codex cannot change the model provider of a session.",
    );
  }
  return {
    ...(model && model.model !== current.model?.model &&
      { model: model.model }),
    ...(effort && effort !== current.variant && { effort }),
  };
}
