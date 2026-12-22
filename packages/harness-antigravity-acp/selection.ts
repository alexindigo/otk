// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PromptSendInput, SessionID } from "@otk/contract";
import { AdapterFailure, object, text } from "./acp.ts";
import {
  type ConfigCatalog,
  configCatalog,
  resolveAcpSelection,
} from "./catalogs.ts";

export type StoredSelection = {
  mode?: string;
  model?: string;
  variant?: string;
};
type WriteConfig = (configId: string, value: string) => Promise<unknown>;

export class SelectionStore {
  readonly #memory = new Map<SessionID, StoredSelection>();
  readonly #writes = new Map<SessionID, Promise<void>>();

  constructor(private readonly context: Context) {}

  async get(id: SessionID, signal: AbortSignal) {
    signal.throwIfAborted();
    const storage = this.context.storage;
    if (!storage) return this.#memory.get(id);
    await this.#writes.get(id);
    const result = await storage.get({ key: `sessions.selection/${id}` }, {
      signal,
    });
    signal.throwIfAborted();
    const row = object(result.value);
    if (!row) return;
    const mode = text(row.mode),
      model = text(row.model),
      variant = text(row.variant);
    return mode || model || variant ? { mode, model, variant } : undefined;
  }

  save(id: SessionID, value: StoredSelection, signal: AbortSignal) {
    const storage = this.context.storage;
    const key = `sessions.selection/${id}`;
    const { mode, model, variant } = value;
    const selected = {
      ...(mode ? { mode } : {}),
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
    };
    const empty = !mode && !model && !variant;
    if (!storage) {
      if (empty) this.#memory.delete(id);
      else this.#memory.set(id, selected);
      return Promise.resolve();
    }
    const queued = (this.#writes.get(id) ?? Promise.resolve()).then(
      async () => {
        if (empty) await storage.delete({ key }, { signal });
        else await storage.put({ key, value: selected }, { signal });
      },
    ).catch(() => {
      if (!signal.aborted) {
        this.context.log({ text: "Could not save ACP session selection." });
      }
    }).finally(() => {
      if (this.#writes.get(id) === queued) this.#writes.delete(id);
    });
    this.#writes.set(id, queued);
    return queued;
  }
}

export function confirmedSelection(
  config: ConfigCatalog | undefined,
): StoredSelection {
  return {
    mode: config?.mode?.selected,
    model: config?.model?.selected,
    variant: config?.thoughtLevel?.selected,
  };
}

export async function restoreSelection(
  raw: unknown,
  saved: StoredSelection,
  write: WriteConfig,
) {
  const categories = [
    ["mode", "mode"],
    ["model", "model"],
    ["variant", "thoughtLevel"],
  ] as const;
  let current = configCatalog(raw);
  for (const [key, category] of categories) {
    const choice = saved[key], option = current[category];
    if (
      key === "variant" && saved.model &&
      current.model?.selected !== saved.model
    ) continue;
    if (
      choice && option && choice !== option.selected &&
      option.values.some((item) => item.id === choice)
    ) {
      raw = await write(option.configId, choice);
      current = configCatalog(raw);
    }
  }
  const savedChoices: StoredSelection = {};
  for (const [key, category] of categories) {
    const choice = saved[key], option = current[category];
    if (
      choice && option?.selected === choice &&
      option.values.some((item) => item.id === choice)
    ) {
      savedChoices[key] = choice;
    }
  }
  if (saved.model && !savedChoices.model) delete savedChoices.variant;
  return { raw, savedChoices };
}

export async function applySelection(
  current: () => ConfigCatalog | undefined,
  input: PromptSendInput,
  write: (configId: string, value: string) => Promise<void>,
) {
  const plan = resolveAcpSelection(
    current(),
    input.selection,
    input.selectionEdits,
  );
  if (plan.mode) {
    const mode = current()?.mode;
    if (!mode?.values.some((choice) => choice.id === plan.mode)) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    if (plan.mode !== mode.selected) await write(mode.configId, plan.mode);
  }
  if (plan.model) {
    const model = current()?.model;
    if (!model?.values.some((choice) => choice.id === plan.model)) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    if (plan.model !== model.selected) await write(model.configId, plan.model);
  }
  if (plan.variant) {
    const thought = current()?.thoughtLevel;
    const offered = thought?.values.some((choice) =>
      choice.id === plan.variant
    ) === true;
    if (!offered) {
      if (plan.explicitVariant) {
        throw new AdapterFailure(
          "params",
          "That ACP selection is not offered",
        );
      }
      return;
    }
    if (plan.variant !== thought!.selected) {
      await write(thought!.configId, plan.variant);
      if (current()?.thoughtLevel?.selected !== plan.variant) {
        throw new AdapterFailure(
          "params",
          "That ACP selection is not offered",
        );
      }
    }
  }
}
