// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelFact, PromptSendInput, SelectionFact } from "@otk/contract";

type Model = ModelFact & { provider: string };
export type AppliedSelection = Omit<SelectionFact, "model" | "ext"> & {
  model?: Model;
};
export type SelectionField = "agent" | "model" | "variant";
export type SelectionRequest =
  & AppliedSelection
  & Pick<PromptSendInput, "selectionEdits">;
type VariantChoice =
  | { kind: "keep" }
  | { kind: "default" }
  | { kind: "set"; value: string };

export interface SelectionPlan {
  agent?: string;
  model?: Model;
  variant: VariantChoice;
  defaultsFrom?: string;
}

function sameModel(left?: Model, right?: Model): boolean {
  return !!left && !!right && left.provider === right.provider &&
    left.model === right.model;
}

/** Omitted fields keep their applied value unless the caller records a reset. */
export function planSelection(
  applied: AppliedSelection,
  request: SelectionRequest,
): SelectionPlan {
  const agent = request.agent === applied.agent ? undefined : request.agent;
  const model = request.model && !sameModel(request.model, applied.model)
    ? { provider: request.model.provider, model: request.model.model }
    : undefined;
  const follows = request.variant !== undefined ||
    request.selectionEdits?.includes("variant") || !!model ||
    agent !== undefined && request.model !== undefined;
  const variant: VariantChoice = !follows
    ? { kind: "keep" }
    : request.variant === undefined
    ? { kind: "default" }
    : { kind: "set", value: request.variant };
  const defaultsFrom = agent ?? applied.agent ?? request.agent;
  return {
    ...(agent === undefined ? {} : { agent }),
    ...(model ? { model } : {}),
    variant,
    ...(variant.kind === "default" && defaultsFrom !== undefined
      ? { defaultsFrom }
      : {}),
  };
}
