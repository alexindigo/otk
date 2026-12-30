// SPDX-License-Identifier: LGPL-3.0-only
import type { DraftChange } from "@otk/client";
import type { PromptProps } from "../../registries/prompt.ts";

/** An admitted operation keeps its writer and its journal, not the live route. */
export function captureDraftSettlement(
  props: Pick<PromptProps, "onChange" | "captureDraftWriter">,
  reconcile: (update: DraftChange) => void,
): PromptProps["onChange"] {
  const write = props.captureDraftWriter?.() ?? props.onChange;
  return function settleCapturedDraft(update) {
    reconcile(update);
    return write(update);
  };
}
