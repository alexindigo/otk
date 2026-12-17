// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DirectoryAgentFact,
  SelectionFact,
  SessionAgentFact,
  SessionModelsResult,
} from "@otk/contract";
import { object, text } from "./acp.ts";

export const provider = "antigravity";
type Choice = { id: string; name: string; description?: string };
type Select = { configId: string; selected?: string; values: Choice[] };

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
  if (!values.length) return undefined;
  const selected = text(row.selected);
  return selected === undefined
    ? { configId, values }
    : { configId, selected, values };
}

export function configCatalog(raw: unknown) {
  const options = object(raw)?.configOptions;
  let model: Select | undefined, mode: Select | undefined;
  for (const row of Array.isArray(options) ? options : []) {
    const option = object(row), configId = text(option?.id);
    if (!configId || option?.type !== "select") continue;
    const values = choices(option.options);
    if (!values.length) continue;
    const select = { configId, selected: text(option.currentValue), values };
    if (option.category === "model") model ??= select;
    if (option.category === "mode") mode ??= select;
  }
  return { model, mode };
}

export type ConfigCatalog = ReturnType<typeof configCatalog>;

export function mergeConfigCatalog(
  previous: ConfigCatalog | undefined,
  next: ConfigCatalog | undefined,
): ConfigCatalog {
  return {
    model: next?.model ?? previous?.model,
    mode: next?.mode ?? previous?.mode,
  };
}

export function parseCliModels(
  stdout: string,
  configId = "model",
  selected?: string,
): ConfigCatalog | undefined {
  const seen = new Set<string>();
  const values: Choice[] = [];
  for (const line of stdout.split("\n")) {
    const columns = line.split("\t");
    if (columns.length !== 2) continue;
    const id = columns[0].trim(), name = columns[1].trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    values.push({ id, name });
  }
  if (!values.length) return undefined;
  return {
    model: {
      configId,
      ...(selected && seen.has(selected) ? { selected } : {}),
      values,
    },
    mode: undefined,
  };
}

export function mergeCliModels(
  previous: ConfigCatalog | undefined,
  cli: ConfigCatalog,
): ConfigCatalog {
  if (!cli.model) return previous ?? cli;
  const { values } = cli.model;
  const { configId = "model", selected } = previous?.model ?? {};
  return {
    model: {
      configId,
      ...(selected && values.some((value) => value.id === selected)
        ? { selected }
        : {}),
      values,
    },
    mode: previous?.mode,
  };
}

export function serializeConfigCatalog(config: ConfigCatalog): {
  model?: Select;
  mode?: Select;
} {
  return {
    ...(config.model ? { model: config.model } : {}),
    ...(config.mode ? { mode: config.mode } : {}),
  };
}

export function parseConfigCatalog(raw: unknown): ConfigCatalog | undefined {
  const row = object(raw);
  if (!row) return undefined;
  const model = parseSelect(row.model);
  const mode = parseSelect(row.mode);
  if (!model && !mode) return undefined;
  return { model, mode };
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
      return {
        ref: { provider, model: id },
        name,
        providerName: "Antigravity",
        status: "active",
      };
    }) ?? [],
    defaults: model?.selected
      ? [{ model: { provider, model: model.selected } }]
      : undefined,
  };
}

export function agentCatalog(
  config: ConfigCatalog | undefined,
): SessionAgentFact[] {
  return config?.mode?.values ?? [];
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
  };
}
