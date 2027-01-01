// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AgentOption,
  type ModelCatalog,
  type ModelRef,
  type PromptInput,
  sameModelRef,
  type SelectionField as EditedField,
  type UserMessage,
} from "@otk/protocol";
import type { Draft } from "./drafts.ts";

export type SelectionSource =
  | "explicit"
  | "restored"
  | "pending"
  | "configured"
  | "default"
  | "absent";

/** Provenance is independent of whether the corresponding catalog can be picked. */
export function selectionProvenance(
  source: SelectionSource,
): string | undefined {
  switch (source) {
    case "explicit":
      return "Draft choice";
    case "restored":
      return "Session choice";
    case "pending":
      return "Waiting for native confirmation";
    case "configured":
    case "default":
      return "Native default";
    case "absent":
      return undefined;
  }
}

export interface SelectionField<T> {
  value?: T;
  source: SelectionSource;
  /** Explicit choices and this session's restored choices belong to the user. */
  userChosen: boolean;
}
export interface PromptSelectionContext {
  /** Prior prompt or native session choices, never copied into the draft. */
  context?: SelectionContext & {
    pending?: true;
    admittedSelection?: SelectionContext;
  };
  /** Primary, non-hidden agents, in the backend's configured-default order. */
  agents: readonly AgentOption[];
  catalog?: ModelCatalog;
}
export interface PromptSelection {
  applies: { agent: true; model: true; variant: boolean };
  /** The captured choices: what this draft would send. */
  input: PromptChoices;
  /** Which of them the person changed; the rest keeps the session's applied
   * selection (addendum 4). */
  selectionEdits: EditedField[];
  agent: SelectionField<string> & {
    name?: string;
    color?: AgentOption["color"];
  };
  model: SelectionField<ModelRef> & {
    name?: string;
    providerName?: string;
    variants: readonly string[];
    unavailable: boolean;
  };
  variant: SelectionField<string>;
  /** Whether this mode and model offer a variant picker and cycling. */
  variantSelectable: boolean;
  /** Selected menu row / cycle position, independent of the applied value. */
  variantChoice?: string;
}
export type PromptChoices = Pick<
  PromptInput,
  "agent" | "model" | "variant" | "selectionEdits"
>;

type SelectionContext = Pick<UserMessage, "agent" | "model" | "variant">;

/** The native session's live selection is the one authority for the next
 * prompt. The latest prompt is history: it only fills what the session does
 * not report (V1 reports nothing), and a model always keeps the variant of
 * its own source, so no tuple is assembled from two different models. */
export function appliedSessionSelection(
  latestPrompt: SelectionContext | undefined,
  sessionSelection: SelectionContext | undefined,
): SelectionContext | undefined {
  if (!sessionSelection) return latestPrompt;
  if (!latestPrompt) return sessionSelection;
  const live = sessionSelection.model;
  return {
    agent: sessionSelection.agent ?? latestPrompt.agent,
    model: live ?? latestPrompt.model,
    variant: !live
      ? latestPrompt.variant
      : sessionSelection.variant === undefined &&
          sameModelRef(latestPrompt.model, live)
      ? latestPrompt.variant
      : sessionSelection.variant,
  };
}

/** An empty transcript still has the native session's applied selection. */
export function resolveSessionSelectionContext(
  latestPrompt: SelectionContext | undefined,
  sessionSelection: SelectionContext | undefined,
  pending = false,
  admittedSelection?: SelectionContext,
): PromptSelectionContext["context"] {
  const applied = appliedSessionSelection(latestPrompt, sessionSelection) ??
    (pending ? { pending: true as const } : undefined);
  return admittedSelection ? { ...applied, admittedSelection } : applied;
}

/** What a Send carries: the captured choices and the edited fields. */
export function submittedChoices(selection: PromptSelection): PromptChoices {
  return { ...selection.input, selectionEdits: [...selection.selectionEdits] };
}

/** Promotion may bring choices made after Send captured the draft. */
export function mergeRehomedSelection(
  captured: PromptChoices,
  rehomedDraft: Readonly<Choices>,
): PromptChoices {
  const merged = {
    ...captured,
    ...(rehomedDraft.agent === undefined ? {} : { agent: rehomedDraft.agent }),
    ...(rehomedDraft.model === undefined ? {} : { model: rehomedDraft.model }),
    ...(Object.hasOwn(rehomedDraft, "variant")
      ? { variant: rehomedDraft.variant }
      : {}),
  };
  if (captured.selectionEdits === undefined) return merged;
  return {
    ...merged,
    selectionEdits: [
      ...new Set([
        ...captured.selectionEdits,
        ...selectionEdits(rehomedDraft, true, () => true),
      ]),
    ],
  };
}

/** The selection fields the person changed on this draft (addendum 4). The
 * rest is captured context, which keeps the session's applied value. A
 * variant counts only as an explicit Default or a variant the model offers:
 * an unavailable catalog value is never a reset. */
export function selectionEdits(
  draft: Readonly<Choices>,
  variantApplies: boolean,
  offered: (variant: string) => boolean,
): EditedField[] {
  const edits: EditedField[] = [];
  if (draft.agent !== undefined) edits.push("agent");
  if (draft.model !== undefined) edits.push("model");
  if (
    variantApplies && Object.hasOwn(draft, "variant") &&
    (draft.variant === undefined || offered(draft.variant))
  ) edits.push("variant");
  return edits;
}
type Choices =
  & Pick<Draft, "agent" | "model" | "variant">
  & Partial<Pick<Draft, "mode">>;

/** Legacy providers use their name as identity; display labels are never IDs. */
export function agentIdentity(agent: Pick<AgentOption, "id" | "name">): string {
  return agent.id ?? agent.name;
}

function resolve<T>(
  explicit: T | undefined,
  restored: T | undefined,
  configured?: T,
  fallback?: T,
): SelectionField<T> {
  if (explicit !== undefined) return field("explicit", explicit);
  if (restored !== undefined) return field("restored", restored);
  if (configured !== undefined) {
    return field("configured", configured);
  }
  if (fallback !== undefined) return field("default", fallback);
  return field("absent");
}

function field<T>(source: SelectionSource, value?: T): SelectionField<T> {
  return {
    ...(value !== undefined || source === "explicit" ? { value } : {}),
    source,
    userChosen: source === "explicit" || source === "restored",
  };
}

function modelInfo(model: ModelRef | undefined, catalog?: ModelCatalog) {
  const provider = catalog?.providers.find((item) =>
    item.id === model?.provider
  );
  const info = provider?.models.find((item) => item.id === model?.model);
  return { provider, info };
}

/** One projection for both next-prompt display and submission. No state is seeded. */
export function effectiveSelection(
  draft: Readonly<Choices>,
  input: PromptSelectionContext,
): PromptSelection {
  const applied = projectSelection(draft, input);
  const admitted = input.context?.admittedSelection;
  if (!admitted) return applied;
  const display = projectSelection(draft, {
    ...input,
    context: { ...input.context, ...admitted },
  });
  return {
    ...display,
    agent: markPendingChoice(display.agent, admitted.agent !== undefined),
    model: markPendingChoice(display.model, admitted.model !== undefined),
    variant: markPendingChoice(
      display.variant,
      Object.hasOwn(admitted, "variant"),
    ),
    input: applied.input,
    selectionEdits: applied.selectionEdits,
  };
}

function markPendingChoice<T extends SelectionField<unknown>>(
  choice: T,
  pending: boolean,
): T {
  return pending && choice.source === "restored"
    ? { ...choice, source: "pending" }
    : choice;
}

/** Catalog/agent defaults apply only once the session selection is not pending. */
export function shouldUseCatalogDefault(pending: boolean | undefined): boolean {
  return !pending;
}

function projectSelection(
  draft: Readonly<Choices>,
  { context, agents, catalog }: PromptSelectionContext,
): PromptSelection {
  // A catalog can arrive before the session's selection. A pending read is
  // not evidence that this session uses the catalog or agent default.
  const pending = context?.pending;
  const useDefault = shouldUseCatalogDefault(pending);
  const agent = resolve(
    draft.agent,
    context?.agent,
    useDefault ? agents[0] && agentIdentity(agents[0]) : undefined,
  );
  const option = agents.find((item) => agentIdentity(item) === agent.value);
  const catalogDefault = catalog?.defaultState === "unknown"
    ? undefined
    : catalog?.default;
  const model = resolve(
    draft.model,
    context?.model,
    useDefault ? option?.model : undefined,
    useDefault ? catalogDefault : undefined,
  );
  const { provider, info } = modelInfo(model.value, catalog);
  const valid = (value: string | undefined) =>
    value !== undefined &&
    (catalog === undefined || info?.variants.includes(value));
  // Native defaults apply only to the agent's own effective model. The same
  // fallback applies after Default or an invalid choice omits the wire field.
  const configuredVariant = option?.model?.provider === model.value?.provider &&
      option?.model?.model === model.value?.model && valid(option?.variant)
    ? option?.variant
    : !option?.model && catalog?.default?.provider === model.value?.provider &&
        catalog?.default?.model === model.value?.model &&
        valid(catalog?.defaultVariant)
    ? catalog?.defaultVariant
    : undefined;
  const variant = Object.hasOwn(draft, "variant")
    ? field("explicit", draft.variant)
    : resolve(undefined, context?.variant, configuredVariant);
  const applies = {
    agent: true as const,
    model: true as const,
    variant: draft.mode !== "shell",
  };
  const requestedVariant = !applies.variant
    ? field<string>("absent")
    : variant.value === undefined || valid(variant.value)
    ? variant
    : field<string>("absent");
  const effectiveVariant = applies.variant &&
      requestedVariant.value === undefined && configuredVariant !== undefined
    ? field("configured", configuredVariant)
    : requestedVariant;
  return {
    applies,
    input: {
      agent: agent.value,
      model: model.value,
      ...(applies.variant ? { variant: requestedVariant.value } : {}),
    },
    selectionEdits: selectionEdits(draft, applies.variant, (v) => !!valid(v)),
    agent: { ...agent, name: option?.name, color: option?.color },
    model: {
      ...model,
      name: info?.name || model.value?.model ||
        (pending
          ? "Loading session model"
          : catalog?.defaultState === "unknown"
          ? "Backend default (not reported)"
          : undefined),
      providerName: provider?.name ?? model.value?.provider,
      variants: info?.variants ?? [],
      unavailable: catalog !== undefined && model.value !== undefined && !info,
    },
    variant: effectiveVariant,
    variantSelectable: applies.variant && !!info?.variants.length,
    variantChoice: requestedVariant.value,
  };
}

/** Selecting a model retains only explicit variants that it advertises. */
export function chooseModel(
  draft: Draft,
  model: ModelRef,
  { catalog, context }: PromptSelectionContext,
): Draft {
  const { info } = modelInfo(model, catalog);
  const next = { ...draft, model: { ...model } };
  // A restored choice that becomes invalid is explicitly cleared too. Otherwise
  // it can reappear when the user returns to its previous model.
  const variant = Object.hasOwn(draft, "variant")
    ? draft.variant
    : context?.variant;
  return catalog !== undefined && variant !== undefined &&
      !info?.variants.includes(variant)
    ? { ...next, variant: undefined }
    : next;
}

/** An agent's configured choices apply on this intent, not on every projection. */
export function chooseAgent(
  draft: Draft,
  id: string,
  context: PromptSelectionContext,
): Draft {
  const agent = context.agents.find((item) => agentIdentity(item) === id);
  if (!agent) return draft;
  let next: Draft = { ...draft, agent: id };
  if (agent.model) next = chooseModel(next, agent.model, context);
  if (agent.variant !== undefined) {
    next = { ...next, variant: agent.variant };
  }
  return next;
}

/** Undefined deliberately selects Default, overriding restore/configuration. */
export function chooseVariant(
  draft: Draft,
  variant: string | undefined,
  context: PromptSelectionContext,
): Draft {
  if (
    context.catalog !== undefined && variant !== undefined &&
    !effectiveSelection(draft, context).model.variants.includes(variant)
  ) return draft;
  return { ...draft, variant };
}

/** Changing a draft's adapter slot resets agent and variant cleanly without
 * losing user input or attachments. Passing model=undefined selects the slot's
 * default model (Contract A14). */
export function chooseSlot(
  draft: Draft,
  slot: string,
  model?: ModelRef,
  context?: PromptSelectionContext,
): Draft {
  const { agent: _agent, variant: _variant, model: _model, ...rest } = draft;
  const base: Draft = { ...rest, slot };
  if (!model) return base;
  return context ? chooseModel(base, model, context) : { ...base, model };
}

export interface DraftOfferCapabilities {
  readonly files?: boolean;
  readonly images?: boolean;
  readonly pdf?: boolean;
  readonly shell?: boolean;
}

/** Pre-Send validation for a draft against its selected adapter slot. Flags
 * unsupported chips or modes without deleting user input. */
export function draftOfferIssues(
  draft: Readonly<Draft>,
  capabilities: DraftOfferCapabilities,
): string[] {
  const issues: string[] = [];
  if (draft.mode === "shell" && !capabilities.shell) {
    issues.push("Shell mode is not supported by the selected adapter.");
  }
  let hasFileMention = false;
  let hasPdf = false;
  let hasImage = false;
  for (const chip of draft.chips) {
    const part = chip.part;
    if (part.kind !== "file") continue;
    if (part.source !== "upload") {
      hasFileMention = true;
    } else if (part.mime === "application/pdf") {
      hasPdf = true;
    } else if (part.mime.startsWith("image/")) {
      hasImage = true;
    }
  }
  if (hasFileMention && !capabilities.files) {
    issues.push("@file references are not supported by the selected adapter.");
  }
  if (hasPdf && !capabilities.pdf) {
    issues.push("PDF attachments are not supported by the selected adapter.");
  }
  if (hasImage && !capabilities.images) {
    issues.push("Image attachments are not supported by the selected adapter.");
  }
  return issues;
}
