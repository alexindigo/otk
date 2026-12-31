// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AppliedSelection,
  planSelection,
  type SelectionField,
  selectionFieldEdited,
  type SelectionPlan,
  type SelectionRequest,
} from "./selection-plan.ts";
import {
  type ActionOperation,
  readWithLocationFallback,
  refuse,
  type V2Client,
} from "./client.ts";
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

type AgentEntry = {
  id: string;
  mode?: string;
  hidden?: boolean;
  model?: { providerID: string; id: string; variant?: string };
};

/** The agent native runs a turn with: the named one, else native's default.
 * Native lists its default first among the agents a session can select. */
export function runningAgent<T extends AgentEntry>(
  agents: readonly T[],
  id?: string,
): T | undefined {
  return id !== undefined
    ? agents.find((entry) => entry.id === id)
    : agents.find((entry) => entry.mode !== "subagent" && !entry.hidden);
}

async function nativeAgents(
  client: V2Client,
  session: NativeSession,
  signal?: AbortSignal,
  purpose?: "send",
  onRead?: () => void,
) {
  onRead?.();
  return (await readWithLocationFallback(
    (location) =>
      client.read(
        (api) => api.agent.list(location ? { location } : {}, { signal }),
        signal,
        purpose === "send" ? "control" : "interactive",
      ),
    session.location?.directory,
  )).data ?? [];
}

/** What native applies to the session's next turn when it has no model of
 * its own: its running agent's configured model, else native's default for
 * its location. A session without an agent runs native's default agent. A
 * prompt naming that same model is no change. */
export async function nativeApplied(
  client: V2Client,
  session: NativeSession,
  operation?: ActionOperation,
  purpose?: "send",
  onRead?: () => void,
): Promise<AppliedSelection> {
  const applied = appliedSelection(session);
  if (applied.model) return applied;
  const signal = operation?.signal;
  const configured = runningAgent(
    await nativeAgents(client, session, signal, purpose, onRead),
    session.agent,
  )?.model;
  const model = configured ?? (await readWithLocationFallback(
    (location) =>
      client.read(
        (api) => api.model.default(location ? { location } : {}, { signal }),
        signal,
        purpose === "send" ? "control" : "interactive",
      ),
    session.location?.directory,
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
  operation: ActionOperation | undefined,
  applied: AppliedSelection,
  purpose?: "send",
  onRead?: () => void,
): Promise<NativeSession["model"] | undefined> {
  if (plan.variant.kind === "keep" && !plan.model) return undefined;
  const model = plan.model ??
    (session.model
      ? { provider: session.model.providerID, model: session.model.id }
      : applied.model);
  if (!model) {
    if (plan.variant.kind === "default") return undefined;
    refuse("native.rejected", "A model is required to choose a variant.");
  }
  const identity = { providerID: model.provider, id: model.model };
  if (plan.variant.kind === "set") {
    return { ...identity, variant: plan.variant.value };
  }
  const configured = runningAgent(
    await nativeAgents(client, session, operation?.signal, purpose, onRead),
    plan.defaultsFrom ?? session.agent,
  )?.model;
  const variant = sameModel(configured, identity)
    ? configured?.variant
    : undefined;
  return { ...identity, ...(variant === undefined ? {} : { variant }) };
}

/** The switches a request needs on this session, planned by the core
 * resolver. An unchanged selection needs none. */
export async function selectionChanges(
  client: V2Client,
  raw: NativeSession,
  input: SelectionRequest,
  operation: ActionOperation | undefined,
  purpose?: "send",
  onRead?: () => void,
): Promise<{ agent?: string; model?: NativeSession["model"] }> {
  const modelEdited = selectionFieldEdited(input, "model");
  // An omitted edit mask allows legacy choices, but only an explicit variant
  // value or a masked reset is a variant edit.
  const variantEdited = selectionFieldEdited(input, "variant") &&
    (input.variant !== undefined || input.selectionEdits !== undefined);
  const agentEdited = selectionFieldEdited(input, "agent");
  const targetAgent = agentEdited && input.agent !== undefined
    ? input.agent
    : raw.agent;
  // Compare to the target agent's native defaults while still planning any
  // switch from the actual current agent.
  const applied =
    (!raw.model && (modelEdited && input.model || variantEdited)) ||
      (variantEdited && targetAgent !== raw.agent)
      ? {
        ...await nativeApplied(
          client,
          targetAgent === raw.agent ? raw : { ...raw, agent: targetAgent },
          operation,
          purpose,
          onRead,
        ),
        agent: raw.agent,
      }
      : appliedSelection(raw);
  const plan = planSelection(applied, input);
  const model = await selectionModel(
    client,
    raw,
    plan,
    operation,
    applied,
    purpose,
    onRead,
  );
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
  purpose?: "send",
  onRead?: () => void,
): Promise<NativeSession> {
  const { agent, model } = await selectionChanges(
    client,
    raw,
    input,
    operation,
    purpose,
    onRead,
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
