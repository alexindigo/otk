// SPDX-License-Identifier: LGPL-3.0-only
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PromptPartInput, SelectionFact } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";

export type PromptContent = Exclude<
  SDKUserMessage["message"]["content"],
  string
>;

const imageTypes = ["image/gif", "image/jpeg", "image/png", "image/webp"];

function mime(part: PromptPartInput): string {
  return part.mime?.split(";", 1)[0].trim().toLowerCase() ?? "";
}

function decodedText(base64: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.fromBase64(base64),
    );
  } catch {
    return undefined;
  }
}

/** Claude Code expands `@path` itself, so a path needs no copy of the file. */
function pathMention(part: PromptPartInput): string {
  const lines = part.range &&
    `#L${part.range.start}${part.range.end ? `-${part.range.end}` : ""}`;
  const path = `${part.path}${lines ?? ""}`;
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/** What Claude Code is sent for a prompt. Anything it cannot take is refused
 * here, before the prompt is handed over. */
export function promptContent(
  parts: readonly PromptPartInput[],
): PromptContent {
  return parts.flatMap((part): PromptContent => {
    if (part.kind === "text" && part.text !== undefined) {
      return part.text ? [{ type: "text", text: part.text }] : [];
    }
    if (part.kind === "agent" && part.name) {
      return part.mention
        ? []
        : [{ type: "text", text: `@agent-${part.name}` }];
    }
    if (part.kind === "file" && part.source === "path" && part.path) {
      return part.mention && !part.range
        ? []
        : [{ type: "text", text: pathMention(part) }];
    }
    const data = part.dataBase64;
    if (part.kind === "file" && data !== undefined) {
      const type = mime(part);
      if (imageTypes.includes(type)) {
        return [{
          type: "image",
          source: {
            type: "base64",
            media_type: type as "image/png",
            data,
          },
        }];
      }
      if (type === "application/pdf") {
        return [{
          type: "document",
          source: { type: "base64", media_type: type, data },
          ...(part.name && { title: part.name }),
        }];
      }
      const value = decodedText(data);
      if (value !== undefined) {
        return [{
          type: "document",
          source: { type: "text", media_type: "text/plain", data: value },
          ...(part.name && { title: part.name }),
        }];
      }
    }
    throw new AdapterFailure(
      "unsupported",
      "Claude Code cannot take this kind of attachment.",
    );
  });
}

export function promptText(content: PromptContent): string {
  return content.map((block) => block.type === "text" ? block.text : "")
    .join("\n").trim();
}

/** Only fields the user has set; the rest stays Claude Code's own choice. */
export function chosen(selection: SelectionFact | undefined) {
  return {
    model: selection?.model?.model,
    effort: selection?.variant,
  };
}
