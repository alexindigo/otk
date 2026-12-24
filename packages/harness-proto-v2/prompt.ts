// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptPart, TurnSendInput } from "@otk/adapter";
import { basename, isAbsolute, toFileUrl } from "@std/path";
import { fault, type Row } from "./http.ts";

function fileAttachment(path: string): Row {
  if (!isAbsolute(path)) throw fault("invalid", "prompt-path-not-absolute");
  return { uri: toFileUrl(path).href, name: basename(path) };
}

function attachment(part: Exclude<PromptPart, { kind: "text" }>): Row {
  switch (part.kind) {
    case "file":
      return fileAttachment(part.path);
    case "image":
      if (part.dataBase64 !== undefined) {
        return { uri: `data:${part.mime};base64,${part.dataBase64}` };
      }
      if (part.path !== undefined) return fileAttachment(part.path);
      throw fault("invalid", "prompt-image-has-no-content");
    default:
      throw fault("unsupported", "prompt-part-not-supported");
  }
}

/**
 * The native prompt body: one text, then its attachments, whose type the
 * server reads from the content. Input that does not fit is refused.
 */
export function nativePrompt(
  { parts, delivery }: Pick<TurnSendInput, "parts" | "delivery">,
): Row {
  if (delivery !== undefined && delivery !== "send") {
    throw fault("unsupported", "delivery-mode-not-supported");
  }
  const texts = parts.filter((part) => part.kind === "text");
  if (texts.length > 1) {
    throw fault("unsupported", "prompt-has-several-texts");
  }
  const files = parts.flatMap((part) =>
    part.kind === "text" ? [] : [attachment(part)]
  );
  if (!parts.length) throw fault("invalid", "prompt-is-empty");
  return {
    text: texts[0]?.text ?? "",
    files: files.length ? files : undefined,
  };
}
