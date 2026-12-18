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

/** Whether the caller edited a selection field, or omitted edit tracking. */
export function selectionFieldEdited(
  request: Pick<SelectionRequest, "selectionEdits">,
  field: SelectionField,
): boolean {
  return request.selectionEdits === undefined ||
    request.selectionEdits.includes(field);
}

/** Omitted or unedited fields keep their applied value unless the caller records a reset. */
export function planSelection(
  applied: AppliedSelection,
  request: SelectionRequest,
): SelectionPlan {
  const agentEdited = selectionFieldEdited(request, "agent");
  const modelEdited = selectionFieldEdited(request, "model");
  const variantEdited = selectionFieldEdited(request, "variant");
  const agent = agentEdited && request.agent !== applied.agent
    ? request.agent
    : undefined;
  const model = modelEdited && request.model &&
      !sameModel(request.model, applied.model)
    ? { provider: request.model.provider, model: request.model.model }
    : undefined;
  const follows = (variantEdited && request.variant !== undefined) ||
    Boolean(request.selectionEdits?.includes("variant")) || !!model ||
    agent !== undefined && modelEdited && request.model !== undefined;
  const variant: VariantChoice = !follows
    ? { kind: "keep" }
    : request.variant === undefined
    ? { kind: "default" }
    : { kind: "set", value: request.variant };
  const defaultsFrom = agent ?? applied.agent;
  return {
    ...(agent === undefined ? {} : { agent }),
    ...(model ? { model } : {}),
    variant,
    ...(variant.kind === "default" && defaultsFrom !== undefined
      ? { defaultsFrom }
      : {}),
  };
}
