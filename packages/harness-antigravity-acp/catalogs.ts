// SPDX-License-Identifier: LGPL-3.0-only
import type {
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

export function selection(config: ConfigCatalog | undefined): SelectionFact {
  return {
    ...(config?.mode?.selected ? { agent: config.mode.selected } : {}),
    ...(config?.model?.selected
      ? { model: { provider, model: config.model.selected } }
      : {}),
  };
}
