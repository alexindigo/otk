// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterErrorInit, TurnSendInput } from "@otk/adapter";

export interface TextBlock {
  readonly type: "text";
  readonly text: string;
}

/**
 * The ACP prompt blocks, or why the input is refused: this adapter sends
 * text only, one prompt at a time.
 */
export function promptBlocks(
  { parts, delivery }: Pick<TurnSendInput, "parts" | "delivery">,
):
  | { readonly blocks: readonly TextBlock[] }
  | { readonly refused: Pick<AdapterErrorInit, "category" | "code"> } {
  if (delivery !== undefined && delivery !== "send") {
    return {
      refused: { category: "unsupported", code: "acp-delivery-mode" },
    };
  }
  const blocks = parts.flatMap((part) =>
    part.kind === "text" ? [{ type: "text" as const, text: part.text }] : []
  );
  if (blocks.length !== parts.length) {
    return {
      refused: { category: "unsupported", code: "acp-prototype-text-only" },
    };
  }
  if (!blocks.length) {
    return { refused: { category: "invalid", code: "acp-prompt-is-empty" } };
  }
  return { blocks };
}
