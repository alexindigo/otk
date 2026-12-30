// SPDX-License-Identifier: LGPL-3.0-only
import { copyText } from "../clipboard.ts";

/** Nested quotes share their outer quote's control; prompts keep their own copy. */
export function showBlockquoteCopy(
  text: string,
  nested: boolean,
  prompt: boolean,
): boolean {
  return !!text && !nested && !prompt;
}

/** Publish success only after the shared clipboard boundary accepts the text. */
export async function copyBlockquote(text: string, copied: () => void) {
  await copyText(text, {
    actionLabel: "Copy quote",
    target: "Quoted passage",
    recovery: "Select the quoted text and copy it manually.",
  });
  copied();
}
