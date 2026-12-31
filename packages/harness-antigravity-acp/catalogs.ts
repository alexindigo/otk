// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DirectoryAgentFact,
  DirectoryCatalogWatchResult,
  SelectionFact,
  SessionAgentFact,
  SessionModelsResult,
} from "@otk/contract";
import { AdapterFailure, object, text } from "./acp.ts";

export const provider = "antigravity";
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/;
const EFFORT_LABEL_RE = /\s*\((low|medium|high|xhigh|extra)\)$/i;

type Choice = { id: string; name: string; description?: string };
type Select = { configId: string; selected?: string; values: Choice[] };

export interface ConfigCatalog {
  model?: Select;
  mode?: Select;
  thoughtLevel?: Select;
  /** Observed variant IDs per base model ID. Empty array = observed absence (model has no thought_level). */
  variantsByModel?: Record<string, string[]>;
}

export interface SplitCliModelEntry {
  id: string;
  name: string;
  variant?: string;
}

export interface ResolvedAcpSelection {
  mode?: string;
  model?: string;
  variant?: string;
  explicitVariant: boolean;
}

export function splitCliModelEntry(
  id: string,
  name: string,
): SplitCliModelEntry {
  const match = EFFORT_SUFFIX_RE.exec(id);
  if (!match) return { id, name };
  const baseId = match[1];
  const variant = match[2];
  const stripped = name.replace(EFFORT_LABEL_RE, "").trim();
  return {
    id: baseId,
    name: stripped || name,
    variant,
  };
}

function sortVariants(levels: Iterable<string>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const level of levels) {
    if (!level || seen.has(level)) continue;
    seen.add(level);
    unique.push(level);
  }
  const canonical = EFFORT_LEVELS.filter((level) => seen.has(level));
  const extra = unique.filter(
    (level) => !(EFFORT_LEVELS as readonly string[]).includes(level),
  );
  return [...canonical, ...extra];
}

function thoughtSelect(
  variants: readonly string[] | undefined,
  configId = "thought_level",
  selected?: string,
  names?: ReadonlyMap<string, Choice>,
): Select | undefined {
  if (!variants?.length) return undefined;
  const values: Choice[] = variants.map(function choice(id) {
    const existing = names?.get(id);
    return existing ? { ...existing } : { id, name: id };
  });
  return {
    configId,
    ...(selected && variants.includes(selected) ? { selected } : {}),
    values,
  };
}

function choices(raw: unknown): Choice[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(function option(value) {
    const row = object(value);
    if (Array.isArray(row?.options)) return choices(row.options);
    const id = text(row?.value), name = text(row?.name);
    return id && name
      ? [{ id, name, description: text(row?.description) }]
      : [];
  });
}

function parseChoice(raw: unknown): Choice | undefined {
  const row = object(raw);
  const id = text(row?.id), name = text(row?.name);
  if (!id || !name) return undefined;
  const description = text(row?.description);
  return description === undefined ? { id, name } : { id, name, description };
}

function parseSelect(raw: unknown): Select | undefined {
  const row = object(raw);
  const configId = text(row?.configId);
  if (!configId || !Array.isArray(row?.values)) return undefined;
  const values = row.values.flatMap(function collect(item) {
    const parsed = parseChoice(item);
    return parsed ? [parsed] : [];
  });
  const selected = text(row.selected);
  if (!values.length && !selected) return undefined;
  return selected === undefined
    ? { configId, values }
    : { configId, selected, values };
}

function parseVariantsByModel(
  raw: unknown,
): Record<string, string[]> | undefined {
  const row = object(raw);
  if (!row) return undefined;
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(row)) {
    if (!key || !Array.isArray(value)) continue;
    const items: string[] = [];
    let valid = true;
    for (const item of value) {
      const id = text(item);
      if (!id) {
        valid = false;
        break;
      }
      items.push(id);
    }
    if (!valid) continue;
    result[key] = items;
  }
  return Object.keys(result).length ? result : undefined;
}

export function configCatalog(
  raw: unknown,
  previous?: ConfigCatalog,
): ConfigCatalog {
  const options = object(raw)?.configOptions;
  let model: Select | undefined;
  let mode: Select | undefined;
  let thoughtLevel: Select | undefined;
  for (const row of Array.isArray(options) ? options : []) {
    const option = object(row), configId = text(option?.id);
    if (!configId || option?.type !== "select") continue;
    const values = choices(option.options);
    const selected = text(option.currentValue);
    if (!values.length && !selected) continue;
    const select: Select = selected === undefined
      ? { configId, values }
      : { configId, selected, values };
    if (option.category === "model") model ??= select;
    if (option.category === "mode") mode ??= select;
    if (option.category === "thought_level") thoughtLevel ??= select;
  }
  const observed = Array.isArray(options) && model?.selected
    ? {
      [model.selected]: thoughtLevel
        ? thoughtLevel.values.map((v) => v.id)
        : [],
    }
    : undefined;
  const variantsByModel = mergeVariantsByModel(
    previous?.variantsByModel,
    observed,
  );
  return {
    model,
    mode,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(variantsByModel ? { variantsByModel } : {}),
  };
}

export function mergeVariantsByModel(
  previous: Record<string, string[]> | undefined,
  next: Record<string, string[]> | undefined,
): Record<string, string[]> | undefined {
  if (!previous && !next) return undefined;
  const merged: Record<string, string[]> = {};
  if (previous) {
    for (const [key, variants] of Object.entries(previous)) {
      merged[key] = [...variants];
    }
  }
  if (next) {
    for (const [key, variants] of Object.entries(next)) {
      merged[key] = [...variants];
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}

export function mergeConfigCatalog(
  previous: ConfigCatalog | undefined,
  next: ConfigCatalog | undefined,
): ConfigCatalog {
  const thoughtLevel = next?.model
    ? next.thoughtLevel
    : (next?.thoughtLevel ?? previous?.thoughtLevel);
  const variantsByModel = mergeVariantsByModel(
    previous?.variantsByModel,
    next?.variantsByModel,
  );
  return {
    model: next?.model ?? previous?.model,
    mode: next?.mode ?? previous?.mode,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(variantsByModel ? { variantsByModel } : {}),
  };
}

export function parseCliModels(
  stdout: string,
  configId = "model",
  selected?: string,
): ConfigCatalog | undefined {
  const baseMap = new Map<string, Choice>();
  const rawVariants = new Map<string, string[]>();
  for (const line of stdout.split("\n")) {
    const columns = line.split("\t");
    if (columns.length !== 2) continue;
    const rawId = columns[0].trim(), rawName = columns[1].trim();
    if (!rawId || !rawName) continue;
    const entry = splitCliModelEntry(rawId, rawName);
    if (!baseMap.has(entry.id)) {
      baseMap.set(entry.id, { id: entry.id, name: entry.name });
    }
    if (entry.variant) {
      let list = rawVariants.get(entry.id);
      if (!list) {
        list = [];
        rawVariants.set(entry.id, list);
      }
      list.push(entry.variant);
    }
  }
  const values = [...baseMap.values()];
  if (!values.length) return undefined;

  const variantsByModel: Record<string, string[]> = {};
  for (const [modelId, levels] of rawVariants.entries()) {
    const sorted = sortVariants(levels);
    if (sorted.length) variantsByModel[modelId] = sorted;
  }
  const hasVariants = Object.keys(variantsByModel).length > 0;

  let resolvedSelected = selected;
  let selectedVariant: string | undefined;
  if (selected) {
    if (baseMap.has(selected)) {
      resolvedSelected = selected;
    } else {
      const splitSelected = splitCliModelEntry(selected, selected);
      if (splitSelected.variant && baseMap.has(splitSelected.id)) {
        resolvedSelected = splitSelected.id;
        selectedVariant = splitSelected.variant;
      }
    }
  }

  const activeModelId = resolvedSelected ?? values[0]?.id;
  const thoughtLevel = thoughtSelect(
    activeModelId ? variantsByModel[activeModelId] : undefined,
    "thought_level",
    selectedVariant,
  );

  return {
    model: {
      configId,
      ...(resolvedSelected ? { selected: resolvedSelected } : {}),
      values,
    },
    mode: undefined,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(hasVariants ? { variantsByModel } : {}),
  };
}

export function mergeCliModels(
  previous: ConfigCatalog | undefined,
  cli: ConfigCatalog,
): ConfigCatalog {
  if (!cli.model) return previous ?? cli;
  if (!previous) return cli;
  const { values } = cli.model;
  const offeredIds = new Set(values.map((value) => value.id));
  const configId = previous.model?.configId ?? cli.model.configId;

  const prevSelected = previous.model?.selected;
  let selected = prevSelected;
  let legacySelectedVariant: string | undefined;
  if (prevSelected) {
    if (offeredIds.has(prevSelected)) {
      selected = prevSelected;
    } else {
      const splitSelected = splitCliModelEntry(prevSelected, prevSelected);
      if (splitSelected.variant && offeredIds.has(splitSelected.id)) {
        selected = splitSelected.id;
        legacySelectedVariant = splitSelected.variant;
      }
    }
  }

  const preservedPreviousVariants: Record<string, string[]> = {};
  if (previous.variantsByModel) {
    for (
      const [modelId, variants] of Object.entries(previous.variantsByModel)
    ) {
      if (offeredIds.has(modelId)) {
        preservedPreviousVariants[modelId] = [...variants];
      }
    }
  }
  const variantsByModel = mergeVariantsByModel(
    cli.variantsByModel,
    Object.keys(preservedPreviousVariants).length
      ? preservedPreviousVariants
      : undefined,
  );

  const activeModelId = selected ?? values[0]?.id;
  const prevChoiceMap = new Map(
    (previous.thoughtLevel?.values ?? []).map((choice) => [choice.id, choice]),
  );
  const thoughtSelected = selected
    ? (previous.thoughtLevel?.selected ?? legacySelectedVariant)
    : undefined;
  const thoughtLevel = thoughtSelect(
    activeModelId ? variantsByModel?.[activeModelId] : undefined,
    previous.thoughtLevel?.configId ?? cli.thoughtLevel?.configId ??
      "thought_level",
    thoughtSelected,
    prevChoiceMap,
  );

  return {
    model: {
      configId,
      ...(selected ? { selected } : {}),
      values,
    },
    mode: previous.mode,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(variantsByModel ? { variantsByModel } : {}),
  };
}

export function normalizeLegacyFlatCatalog(
  catalog: ConfigCatalog,
): ConfigCatalog {
  if (!catalog.model || catalog.variantsByModel) return catalog;
  const hasCombined = catalog.model.values.some(
    (choice) =>
      splitCliModelEntry(choice.id, choice.name).variant !== undefined,
  );
  if (!hasCombined) return catalog;

  const baseMap = new Map<string, Choice>();
  const rawVariants = new Map<string, string[]>();
  for (const choice of catalog.model.values) {
    const entry = splitCliModelEntry(choice.id, choice.name);
    if (!baseMap.has(entry.id)) {
      baseMap.set(
        entry.id,
        choice.description === undefined
          ? { id: entry.id, name: entry.name }
          : { id: entry.id, name: entry.name, description: choice.description },
      );
    }
    if (entry.variant) {
      let list = rawVariants.get(entry.id);
      if (!list) {
        list = [];
        rawVariants.set(entry.id, list);
      }
      list.push(entry.variant);
    }
  }
  const values = [...baseMap.values()];
  const variantsByModel: Record<string, string[]> = {};
  for (const [modelId, levels] of rawVariants.entries()) {
    const sorted = sortVariants(levels);
    if (sorted.length) variantsByModel[modelId] = sorted;
  }

  let selected = catalog.model.selected;
  let selectedVariant: string | undefined;
  if (catalog.model.selected) {
    if (baseMap.has(catalog.model.selected)) {
      selected = catalog.model.selected;
    } else {
      const splitSelected = splitCliModelEntry(
        catalog.model.selected,
        catalog.model.selected,
      );
      if (splitSelected.variant && baseMap.has(splitSelected.id)) {
        selected = splitSelected.id;
        selectedVariant = splitSelected.variant;
      }
    }
  }

  const activeModelId = selected ?? values[0]?.id;
  const thoughtLevel = catalog.thoughtLevel ?? thoughtSelect(
    activeModelId ? variantsByModel[activeModelId] : undefined,
    "thought_level",
    selectedVariant,
  );

  return {
    model: {
      configId: catalog.model.configId,
      ...(selected ? { selected } : {}),
      values,
    },
    mode: catalog.mode,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(Object.keys(variantsByModel).length ? { variantsByModel } : {}),
  };
}

export function serializeConfigCatalog(config: ConfigCatalog): {
  model?: Select;
  mode?: Select;
  thoughtLevel?: Select;
  variantsByModel?: Record<string, string[]>;
} {
  const variantKeys = config.variantsByModel
    ? Object.keys(config.variantsByModel).sort()
    : [];
  const variantsByModel = variantKeys.length
    ? Object.fromEntries(
      variantKeys.map((key) => [key, [...config.variantsByModel![key]]]),
    )
    : undefined;
  return {
    ...(config.model ? { model: config.model } : {}),
    ...(config.mode ? { mode: config.mode } : {}),
    ...(config.thoughtLevel ? { thoughtLevel: config.thoughtLevel } : {}),
    ...(variantsByModel ? { variantsByModel } : {}),
  };
}

/** Directory discovery owns nonempty choices, never session-only selections. */
export function directoryChoices(config: ConfigCatalog): ConfigCatalog {
  return {
    ...config,
    model: config.model?.values.length
      ? {
        configId: config.model.configId,
        values: config.model.values,
      }
      : undefined,
    mode: config.mode?.values.length
      ? {
        configId: config.mode.configId,
        values: config.mode.values,
      }
      : undefined,
    thoughtLevel: config.thoughtLevel?.values.length
      ? {
        configId: config.thoughtLevel.configId,
        values: config.thoughtLevel.values,
      }
      : undefined,
  };
}

export function parseConfigCatalog(raw: unknown): ConfigCatalog | undefined {
  const row = object(raw);
  if (!row) return undefined;
  const model = parseSelect(row.model);
  const mode = parseSelect(row.mode);
  const thoughtLevel = parseSelect(row.thoughtLevel);
  const variantsByModel = parseVariantsByModel(row.variantsByModel);
  if (!model && !mode && !thoughtLevel) return undefined;
  return normalizeLegacyFlatCatalog({
    model,
    mode,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(variantsByModel ? { variantsByModel } : {}),
  });
}

export function configCatalogEqual(
  left: ConfigCatalog | undefined,
  right: ConfigCatalog | undefined,
): boolean {
  return JSON.stringify(left ? serializeConfigCatalog(left) : null) ===
    JSON.stringify(right ? serializeConfigCatalog(right) : null);
}

export function modelCatalog(
  config: ConfigCatalog | undefined,
): SessionModelsResult {
  const model = config?.model;
  return {
    items: model?.values.map(function entry({ id, name }) {
      const variants = config?.variantsByModel?.[id] ??
        (id === model.selected
          ? config?.thoughtLevel?.values.map((v) => v.id)
          : undefined);
      return {
        ref: { provider, model: id },
        name,
        providerName: "Antigravity",
        status: "active",
        ...(variants && variants.length ? { variants: [...variants] } : {}),
      };
    }) ?? [],
    defaults: model?.selected
      ? [{ model: { provider, model: model.selected } }]
      : undefined,
    ...(config?.thoughtLevel?.selected
      ? { defaultVariant: config.thoughtLevel.selected }
      : {}),
  };
}

export function agentCatalog(
  config: ConfigCatalog | undefined,
  refused: ReadonlySet<string>,
): SessionAgentFact[] {
  return offeredModes(config?.mode?.values ?? [], refused);
}

function offeredModes<T extends SessionAgentFact>(
  choices: T[],
  refused: ReadonlySet<string>,
): T[] {
  return choices.filter(({ id }) => !refused.has(id));
}

export function filterDirectoryAgents(
  result: DirectoryCatalogWatchResult,
  refused: ReadonlySet<string>,
): DirectoryCatalogWatchResult {
  const agents = result.values.agents;
  if (!agents?.value || !refused.size) return result;
  return {
    ...result,
    values: {
      ...result.values,
      agents: { ...agents, value: offeredModes(agents.value, refused) },
    },
  };
}

export function directoryAgentCatalog(
  config: ConfigCatalog | undefined,
): DirectoryAgentFact[] {
  return (config?.mode?.values ?? []).map(function primaryMode(choice) {
    return { ...choice, primary: true, mention: false };
  });
}

export function selection(config: ConfigCatalog | undefined): SelectionFact {
  return {
    ...(config?.mode?.selected ? { agent: config.mode.selected } : {}),
    ...(config?.model?.selected
      ? { model: { provider, model: config.model.selected } }
      : {}),
    ...(config?.model?.selected && config?.thoughtLevel?.selected
      ? { variant: config.thoughtLevel.selected }
      : {}),
  };
}

export function resolveAcpSelection(
  config: ConfigCatalog | undefined,
  inputSelection: SelectionFact | undefined,
  selectionEdits?: readonly string[],
): ResolvedAcpSelection {
  const mode = (!selectionEdits || selectionEdits.includes("agent")) &&
      inputSelection?.agent
    ? inputSelection.agent
    : undefined;

  let model: string | undefined;
  let compatVariant: string | undefined;
  if (
    (!selectionEdits || selectionEdits.includes("model")) &&
    inputSelection?.model?.model
  ) {
    if (inputSelection.model.provider !== provider) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    const requestedModel = inputSelection.model.model;
    const offered = config?.model?.values;
    if (offered?.some((choice) => choice.id === requestedModel)) {
      model = requestedModel;
    } else {
      const split = splitCliModelEntry(requestedModel, requestedModel);
      if (
        split.variant && offered?.some((choice) => choice.id === split.id)
      ) {
        model = split.id;
        compatVariant = split.variant;
      } else {
        throw new AdapterFailure("params", "That ACP selection is not offered");
      }
    }
  }

  let variant: string | undefined;
  let explicitVariant = false;
  if (
    (!selectionEdits || selectionEdits.includes("variant")) &&
    inputSelection?.variant
  ) {
    variant = inputSelection.variant;
    explicitVariant = true;
  } else if (compatVariant) {
    variant = compatVariant;
    explicitVariant = true;
  } else if (model && inputSelection?.variant) {
    variant = inputSelection.variant;
    explicitVariant = false;
  }

  return { mode, model, variant, explicitVariant };
}
