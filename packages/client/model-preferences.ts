// SPDX-License-Identifier: LGPL-3.0-only
import {
  MAX_FAVOURITE_MODELS,
  MAX_RECENT_MODELS,
  type ModelRef,
} from "@otk/protocol";
import { reportDiagnostic } from "./diagnostics.ts";

function same(a: ModelRef, b: ModelRef): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/** Call after a successful send, using its captured model; caller persists via prefs. */
export function recordRecentModel(
  recent: readonly ModelRef[],
  sent: ModelRef | undefined,
): ModelRef[] {
  if (!sent) return [...recent];
  return [{ ...sent }, ...recent.filter((item) => !same(item, sent))]
    .slice(0, MAX_RECENT_MODELS);
}

/** Own successful-send bookkeeping independently of composer/catalog lifetimes. */
export function createModelRecency(input: {
  get(): readonly ModelRef[];
  set(value: ModelRef[]): Promise<unknown>;
  fail(cause: unknown): void;
}): (message: { model?: ModelRef }) => void {
  let writes = Promise.resolve();
  return (message) => {
    if (!message.model) return;
    const model = { ...message.model };
    writes = writes.then(() => input.set(recordRecentModel(input.get(), model)))
      .then(() => {}, (cause) => reportDiagnostic(input.fail, cause));
  };
}

export interface SlottedModelPreference {
  slot?: string;
  model: ModelRef;
}

export function slottedModelKey(
  slot: string | undefined,
  ref: ModelRef,
): string {
  return JSON.stringify([slot ?? "", ref.provider, ref.model]);
}

function sameSlotted(
  a: SlottedModelPreference,
  b: SlottedModelPreference,
): boolean {
  return (a.slot ?? "") === (b.slot ?? "") && same(a.model, b.model);
}

/** One-time migration from legacy ModelRef lists to `{ slot?, model }` entries. */
export function migrateModelPreferences(
  items: readonly (ModelRef | SlottedModelPreference)[],
  defaultSlot?: string,
): SlottedModelPreference[] {
  const seen = new Set<string>();
  const migrated: SlottedModelPreference[] = [];
  for (const item of items) {
    const entry: SlottedModelPreference = "provider" in item
      ? {
        ...(defaultSlot ? { slot: defaultSlot } : {}),
        model: { provider: item.provider, model: item.model },
      }
      : {
        ...(item.slot ? { slot: item.slot } : {}),
        model: { provider: item.model.provider, model: item.model.model },
      };
    const key = slottedModelKey(entry.slot, entry.model);
    if (seen.has(key)) continue;
    seen.add(key);
    migrated.push(entry);
  }
  return migrated;
}

export function recordRecentSlottedModel(
  recent: readonly SlottedModelPreference[],
  sent: SlottedModelPreference | undefined,
): SlottedModelPreference[] {
  if (!sent) return [...recent];
  const entry: SlottedModelPreference = {
    ...(sent.slot ? { slot: sent.slot } : {}),
    model: { ...sent.model },
  };
  return [entry, ...recent.filter((item) => !sameSlotted(item, entry))]
    .slice(0, MAX_RECENT_MODELS);
}

export function toggleFavouriteSlottedModel(
  favourites: readonly SlottedModelPreference[],
  entry: SlottedModelPreference,
): SlottedModelPreference[] {
  const normalized: SlottedModelPreference = {
    ...(entry.slot ? { slot: entry.slot } : {}),
    model: { ...entry.model },
  };
  const rest = favourites.filter((item) => !sameSlotted(item, normalized));
  return rest.length !== favourites.length
    ? rest
    : favourites.length >= MAX_FAVOURITE_MODELS
    ? [...favourites]
    : [normalized, ...rest];
}

/** New favourites go first; at capacity existing favourites are preserved. */
export function toggleFavouriteModel(
  favourites: readonly ModelRef[],
  model: ModelRef,
): ModelRef[] {
  const rest = favourites.filter((item) => !same(item, model));
  return rest.length !== favourites.length
    ? rest
    : favourites.length >= MAX_FAVOURITE_MODELS
    ? [...favourites]
    : [{ ...model }, ...rest];
}
