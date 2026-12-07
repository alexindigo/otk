// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptActionKey, PromptView } from "@otk/client";

/** The choices a prompt's notice offers, in order. Recall reads as Edit
 * here and is offered only when recovering the draft is not. */
export function inlinePromptActions(
  view: PromptView,
): readonly PromptActionKey[] {
  const { actions } = view;
  const keys: PromptActionKey[] = [
    "sendAnyway",
    "checkSend",
    "sendAgain",
    "recoverDraft",
  ];
  if (!actions.recoverDraft.enabled) keys.push("recall");
  return keys.filter((key) => actions[key].enabled);
}
