// SPDX-License-Identifier: LGPL-3.0-only
/** The one selection resolver (addendum 4, rule 2). A prompt carries the
 * selection the composer shows. `selectionEdits` names the fields the person
 * set, including a reset such as an explicit Default variant; every other
 * field is captured context and keeps the session's applied value. Only
 * payloads written before edits were recorded fall back to treating a
 * present field as a request. Only a difference from the applied selection
 * is a switch. Adapters translate the plan; they never compare selections
 * themselves. */
import type { ModelRef } from "./content.ts";

export type SelectionField = "agent" | "model" | "variant";

/** The selection native applies now. Absent fields: native recorded none. */
export interface AppliedSelection {
  agent?: string;
  model?: ModelRef;
  variant?: string;
}

/** A prompt's selection: the shown values and the fields the person set. */
export interface SelectionRequest {
  agent?: string;
  model?: ModelRef;
  variant?: string;
  /** Fields the person set, including to their default. Absent on payloads
   * written before edits were recorded. */
  selectionEdits?: readonly SelectionField[];
}

/** `keep`: the applied variant. `default`: the target model's default, which
 * the adapter resolves (an agent's configured variant, else none). */
export type VariantPlan =
  | { kind: "keep" }
  | { kind: "set"; value: string }
  | { kind: "default" };

/** What the prompt asks of the session's selection. `agent` and `model` are
 * present only when they differ from the applied selection. */
export interface SelectionPlan {
  agent?: string;
  model?: ModelRef;
  variant: VariantPlan;
  /** The agent whose configured variant a `default` resolves to: the new
   * agent, else the applied one, else the captured one native will use. */
  defaultsFrom?: string;
}

export function sameModelRef(a?: ModelRef, b?: ModelRef): boolean {
  return !!a && !!b && a.provider === b.provider && a.model === b.model;
}

/** Which fields a request asks for. A recorded edit mask is authoritative:
 * captured context is never a switch, so `[]` asks for nothing. A payload
 * without a mask asks for every present field. An omitted variant nobody
 * reset is "keep", never a reset (2.275). */
export function editedFields(
  request: SelectionRequest,
): ReadonlySet<SelectionField> {
  if (request.selectionEdits !== undefined) {
    return new Set(request.selectionEdits);
  }
  const edits = new Set<SelectionField>();
  if (request.agent !== undefined) edits.add("agent");
  if (request.model !== undefined) edits.add("model");
  if (request.variant !== undefined) edits.add("variant");
  return edits;
}

export function planSelection(
  applied: AppliedSelection,
  request: SelectionRequest,
): SelectionPlan {
  const edits = editedFields(request);
  const agent = edits.has("agent") && request.agent !== undefined &&
      request.agent !== applied.agent
    ? request.agent
    : undefined;
  // A variant needs a model: an edited variant on a session with no applied
  // model selects the captured one.
  const selects = request.model !== undefined &&
    (edits.has("model") ||
      edits.has("variant") && applied.model === undefined);
  const model = selects && !sameModelRef(request.model, applied.model)
    ? { provider: request.model!.provider, model: request.model!.model }
    : undefined;
  // A new model, or a new agent with its captured model, takes the variant
  // captured for it, else its default: native stops applying an agent's
  // defaults once a session model is selected. Otherwise the variant stays.
  const follows = edits.has("variant") || !!model ||
    agent !== undefined && request.model !== undefined;
  const variant: VariantPlan = !follows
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

/** The applied selection after a plan, once `default` is resolved to a
 * concrete variant (or none). */
export function plannedSelection(
  applied: AppliedSelection,
  plan: SelectionPlan,
  resolvedDefault?: string,
): AppliedSelection {
  const variant = plan.variant.kind === "keep"
    ? applied.variant
    : plan.variant.kind === "set"
    ? plan.variant.value
    : resolvedDefault;
  const model = plan.model ?? applied.model;
  return {
    ...(plan.agent ?? applied.agent
      ? { agent: plan.agent ?? applied.agent }
      : {}),
    ...(model ? { model } : {}),
    ...(variant === undefined ? {} : { variant }),
  };
}

/** Which native switches a plan needs. An unchanged tuple needs none, so it
 * can queue into a busy session. */
export function selectionSwitches(
  applied: AppliedSelection,
  target: AppliedSelection,
): { agent: boolean; model: boolean } {
  return {
    agent: target.agent !== undefined && target.agent !== applied.agent,
    model: target.model !== undefined &&
      (!sameModelRef(target.model, applied.model) ||
        (target.variant ?? "default") !== (applied.variant ?? "default")),
  };
}
