// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DirectoryCatalogWatchResult,
  SelectionFact,
  SessionModelFact,
  SessionModelsResult,
} from "@otk/contract";
import { list, object, type ObjectValue, text } from "./values.ts";
import { joined } from "./work.ts";

type Read = (
  method: string,
  params: ObjectValue,
  signal: AbortSignal,
) => Promise<unknown>;

/** Codex's own provider, which it uses when the configuration names none. */
const defaultProvider = "openai";
const pageModels = 100;

type NativeModels = {
  items: SessionModelFact[];
  preferred?: { model: string; effort?: string };
};

export function modelFacts(
  provider: string,
  name: string | undefined,
  rows: readonly unknown[],
): NativeModels {
  const found: NativeModels = { items: [] };
  for (const value of rows) {
    const row = object(value), model = text(row?.model);
    if (!row || !model || row.hidden === true) continue;
    if (row.isDefault === true) {
      found.preferred = { model, effort: text(row.defaultReasoningEffort) };
    }
    found.items.push({
      ref: { provider, model },
      name: text(row.displayName) ?? model,
      ...(name && { providerName: name }),
      status: "active",
      variants: list(row.supportedReasoningEfforts).flatMap((effort) =>
        text(object(effort)?.reasoningEffort) ?? []
      ),
    });
  }
  return found;
}

/** Codex lists the models it knows. One that the user named in the Codex
 * configuration or a session runs on is offered too. */
export function withModel(
  items: readonly SessionModelFact[],
  { model }: SelectionFact,
): SessionModelFact[] {
  if (!model || items.some(({ ref }) => ref.model === model.model)) {
    return [...items];
  }
  const { providerName } = items[0] ?? {};
  return [
    { ref: model, name: model.model, ...(providerName && { providerName }) },
    ...items,
  ];
}

/** The models of the provider a session or directory uses. */
export class Catalogs {
  readonly #models = new Map<string, Promise<NativeModels>>();

  constructor(private readonly read: Read) {}

  /** Another account or child can offer other models. */
  forget() {
    this.#models.clear();
  }

  async session(
    selection: SelectionFact,
    signal: AbortSignal,
  ): Promise<SessionModelsResult> {
    const provider = selection.model?.provider ?? defaultProvider;
    const { items } = await this.#provider(provider, signal);
    return {
      items: withModel(items, selection),
      ...(selection.model && { defaults: [{ model: selection.model }] }),
      ...(selection.variant && { defaultVariant: selection.variant }),
    };
  }

  /** What a new session in this directory would run on. */
  async directory(
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<SessionModelsResult> {
    const result = object(
      await this.read("config/read", {
        excludeOrigins: true,
        ...(cwd && { cwd }),
      }, signal),
    );
    const config = object(result?.config);
    const provider = text(config?.model_provider) ?? defaultProvider;
    const { items, preferred } = await this.#provider(provider, signal);
    const configured = text(config?.model);
    const model = configured ?? preferred?.model;
    const variant = text(config?.model_reasoning_effort) ??
      (model === preferred?.model ? preferred?.effort : undefined);
    return {
      items: withModel(items, {
        ...(model && { model: { provider, model } }),
      }),
      ...(model && { defaults: [{ model: { provider, model } }] }),
      defaultState: configured ? "configured" : model ? "applied" : "unknown",
      ...(variant && { defaultVariant: variant }),
    };
  }

  async watch(
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<DirectoryCatalogWatchResult> {
    const models = await this.directory(cwd, signal).then(
      (value) => ({ state: "ready", value }),
      () => {
        signal.throwIfAborted();
        return { state: "unavailable" };
      },
    );
    return {
      paths: { style: "posix" },
      // Codex has no agents to choose from, which is not a missing answer.
      values: { models, agents: { state: "ready", value: [] } },
    };
  }

  #provider(provider: string, signal: AbortSignal): Promise<NativeModels> {
    let models = this.#models.get(provider);
    if (!models) {
      // Shared by every caller, so no caller's cancellation may end it.
      const work = models = this.#readModels(
        provider,
        new AbortController().signal,
      );
      this.#models.set(provider, work);
      // A failed read is not an answer to keep.
      work.catch(() => {
        if (this.#models.get(provider) === work) this.#models.delete(provider);
      });
    }
    return joined(models, signal);
  }

  async #readModels(
    provider: string,
    signal: AbortSignal,
  ): Promise<NativeModels> {
    const providers = object(await this.read("modelProvider/list", {}, signal));
    const name = list(providers?.data).map(object).find((row) =>
      row?.id === provider
    )?.name;
    const rows: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = object(
        await this.read("model/list", {
          modelProvider: provider,
          limit: pageModels,
          cursor: cursor ?? null,
        }, signal),
      );
      rows.push(...list(page?.data));
      cursor = text(page?.nextCursor);
    } while (cursor);
    return modelFacts(provider, text(name), rows);
  }
}
