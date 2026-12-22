// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PromptSendInput, SessionID } from "@otk/contract";
import { AdapterFailure, object, text } from "./acp.ts";
import {
  type ConfigCatalog,
  configCatalog,
  resolveAcpSelection,
} from "./catalogs.ts";
import { AcpError } from "./rpc.ts";

export type StoredSelection = {
  mode?: string;
  model?: string;
  variant?: string;
};
type WriteConfig = (configId: string, value: string) => Promise<unknown>;

export function sessionMode(
  requested: string,
  offered: ConfigCatalog["mode"],
  refused: ReadonlySet<string>,
) {
  const available = (value: string) =>
    !refused.has(value) && offered?.values.some(({ id }) => id === value);
  if (available(requested)) return requested;
  return available("default") ? "default" : offered?.selected;
}

export class ModeSelection {
  readonly #refused = new Set<string>();
  readonly refused: ReadonlySet<string> = this.#refused;

  constructor(private readonly changed: () => void) {}

  async apply(
    requested: string,
    offered: ConfigCatalog["mode"],
    write: WriteConfig,
  ) {
    if (!offered) return;
    let mode = sessionMode(requested, offered, this.#refused);
    while (mode && mode !== offered.selected) {
      try {
        return await write(offered.configId, mode);
      } catch (error) {
        if (!(error instanceof AcpError && error.code === -32602)) throw error;
        this.#refused.add(mode);
        this.changed();
        mode = sessionMode(requested, offered, this.#refused);
      }
    }
  }
}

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
  modes: ModeSelection,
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
      const updated = key === "mode"
        ? await modes.apply(choice, option, write)
        : await write(option.configId, choice);
      raw = updated ?? raw;
      current = configCatalog(raw);
    }
  }
  const savedChoices: StoredSelection = {};
  for (const [key, category] of categories) {
    const choice = saved[key], option = current[category];
    if (
      choice && option?.selected === choice &&
      option.values.some((item) => item.id === choice) &&
      (key !== "mode" || !modes.refused.has(choice))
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
  modes: ModeSelection,
) {
  const plan = resolveAcpSelection(
    current(),
    input.selection,
    input.selectionEdits,
  );
  if (plan.mode) {
    await modes.apply(plan.mode, current()?.mode, write);
  }
  if (plan.model) {
    const model = current()?.model;
    if (!model?.values.some((choice) => choice.id === plan.model)) {
      throw new AdapterFailure("params", "That ACP selection is not offered");
    }
    if (plan.model !== model.selected) await write(model.configId, plan.model);
  }
  const thought = current()?.thoughtLevel;
  if (
    plan.variant && thought && plan.variant !== thought.selected &&
    thought.values.some(({ id }) => id === plan.variant)
  ) {
    await write(thought.configId, plan.variant);
  }
}
