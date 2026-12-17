// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import {
  type AppliedSelection,
  planSelection,
  type SelectionField,
  selectionFieldEdited,
  type SelectionPlan,
  type SelectionRequest,
} from "./selection-plan.ts";
import type { ActionOperation, V2Client } from "./client.ts";
import type { NativeSession } from "./messages.ts";

/** Neutral agent/model/variant choice for one native submission. */
export type SelectionInput = SelectionRequest;

/** A deliberate selection (a command's or a picker's), from a payload that
 * names no edits: every given field is chosen, and a given model chooses its
 * variant too, so an omitted variant there means Default. */
export function deliberateSelection(input: SelectionInput): SelectionRequest {
  if (input.selectionEdits) return input;
  const edits: SelectionField[] = [];
  if (input.agent !== undefined) edits.push("agent");
  if (input.model !== undefined) edits.push("model", "variant");
  else if (input.variant !== undefined) edits.push("variant");
  return { ...input, selectionEdits: edits };
}

type Identity = { providerID: string; id: string };
const sameModel = (a?: Identity | null, b?: Identity | null) =>
  !!a && !!b && a.providerID === b.providerID && a.id === b.id;

/** The selection native applies now, in neutral terms. */
export function appliedSelection(session: NativeSession): AppliedSelection {
  return {
    ...(session.agent ? { agent: session.agent } : {}),
    ...(session.model
      ? {
        model: { provider: session.model.providerID, model: session.model.id },
        ...(session.model.variant === undefined
          ? {}
          : { variant: session.model.variant }),
      }
      : {}),
  };
}

/** What native applies to the session's next turn when it has no model of
 * its own: its agent's configured model, else native's default for its
 * location. A prompt naming that same model is no change. */
export async function nativeApplied(
  client: V2Client,
  session: NativeSession,
  operation?: ActionOperation,
): Promise<AppliedSelection> {
  const applied = appliedSelection(session);
  if (applied.model) return applied;
  const signal = operation?.signal;
  const configured = session.agent
    ? (await client.read(
      (api) => api.agent.list({ location: session.location }, { signal }),
      signal,
      "interactive",
    )).data.find((entry) => entry.id === session.agent)?.model
    : undefined;
  const model = configured ?? (await client.read(
    (api) => api.model.default({ location: session.location }, { signal }),
    signal,
    "interactive",
  )).data;
  if (!model) return applied;
  return {
    ...applied,
    model: { provider: model.providerID, model: model.id },
    ...(configured?.variant === undefined
      ? {}
      : { variant: configured.variant }),
  };
}

/** The only V2 builder of a native model value. It translates the core plan;
 * a `default` variant resolves to the agent's configured variant for that
 * model, since V2 stops applying an agent's model defaults once a session
 * model is selected. Undefined: the model stays as it is. */
export async function selectionModel(
  client: V2Client,
  session: NativeSession,
  plan: SelectionPlan,
  operation?: ActionOperation,
): Promise<NativeSession["model"] | undefined> {
  if (plan.variant.kind === "keep" && !plan.model) return undefined;
  const identity = plan.model
    ? { providerID: plan.model.provider, id: plan.model.model }
    : session.model
    ? { providerID: session.model.providerID, id: session.model.id }
    : undefined;
  if (!identity) {
    if (plan.variant.kind === "default") return undefined;
    throw new OperationFailure(
      "rejected",
      "native.rejected",
      new Error("A model is required to choose a variant"),
    );
  }
  if (plan.variant.kind === "set") {
    return { ...identity, variant: plan.variant.value };
  }
  let variant: string | undefined;
  const agent = plan.defaultsFrom ?? session.agent;
  if (agent) {
    const agents = await client.read(
      (api) =>
        api.agent.list({ location: session.location }, {
          signal: operation?.signal,
        }),
      operation?.signal,
      "interactive",
    );
    const configured = agents.data.find((entry) => entry.id === agent)?.model;
    if (sameModel(configured, identity)) variant = configured?.variant;
  }
  return { ...identity, ...(variant === undefined ? {} : { variant }) };
}

/** The switches a request needs on this session, planned by the core
 * resolver. An unchanged selection needs none. */
export async function selectionChanges(
  client: V2Client,
  raw: NativeSession,
  input: SelectionRequest,
  operation: ActionOperation | undefined,
): Promise<{ agent?: string; model?: NativeSession["model"] }> {
  // Without a model of its own the session runs native's choice; compare
  // against that, so naming the same model is no switch.
  const applied = !raw.model && input.model &&
      selectionFieldEdited(input, "model")
    ? await nativeApplied(client, raw, operation)
    : appliedSelection(raw);
  const plan = planSelection(applied, input);
  const model = await selectionModel(client, raw, plan, operation);
  if (!raw.model && model && applied.model) {
    const same = model.providerID === applied.model.provider &&
      model.id === applied.model.model &&
      (model.variant ?? "default") === (applied.variant ?? "default");
    if (same) {
      return plan.agent === undefined ? {} : { agent: plan.agent };
    }
  }
  const changeModel = model && (!sameModel(model, raw.model) ||
    (model.variant ?? "default") !== (raw.model?.variant ?? "default"));
  return {
    ...(plan.agent === undefined ? {} : { agent: plan.agent }),
    ...(changeModel ? { model } : {}),
  };
}

/** Apply a prompt's or a picker's selection before a native submission.
 * Each native change is followed by the caller's metadata-only checkpoint. */
export async function applySelection(
  client: V2Client,
  raw: NativeSession,
  input: SelectionRequest,
  operation: ActionOperation | undefined,
  checkpoint: (
    raw: NativeSession,
    change: "agent" | "model",
  ) => Promise<void>,
  beforeChange?: () => Promise<void>,
): Promise<NativeSession> {
  const { agent, model } = await selectionChanges(
    client,
    raw,
    input,
    operation,
  );
  if ((agent !== undefined || model) && beforeChange) await beforeChange();
  if (agent !== undefined) {
    await client.effect(
      (api) => api.session.switchAgent({ sessionID: raw.id, agent }),
      operation,
    );
    raw = { ...raw, agent };
    await checkpoint(raw, "agent");
  }
  if (model) {
    await client.effect(
      (api) => api.session.switchModel({ sessionID: raw.id, model }),
      operation,
    );
    raw = { ...raw, model };
    await checkpoint(raw, "model");
  }
  return raw;
}
