// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelCatalog, ModelRef } from "@otk/protocol";
import {
  slottedModelKey,
  type SlottedModelPreference,
} from "./model-preferences.ts";

export const DEFAULT_MODEL_SENTINEL = "__default__";

export interface ModelPickerEntry {
  key: string;
  ref: ModelRef;
  name: string;
  providerName: string;
  free: boolean | null;
  favourite: boolean;
  subtitle?: string;
  slot?: string;
  slotLabel?: string;
  defaultOffer?: true;
}
export interface ModelPickerGroup {
  key: string;
  label: string;
  items: ModelPickerEntry[];
}
export interface SlottedModelCatalog {
  readonly slot: string;
  readonly label: string;
  readonly catalog?: ModelCatalog;
  readonly connected: boolean;
}
export const modelKey = (ref: ModelRef): string =>
  JSON.stringify([ref.provider, ref.model]);

/** Catalog retrieval policy is independent of rendering and preference storage. */
export function modelGroups(
  catalog: ModelCatalog | undefined,
  favourites: readonly ModelRef[],
  recent: readonly ModelRef[],
  current?: ModelRef,
): ModelPickerGroup[] {
  if (!catalog) return [];
  const favouriteKeys = new Set(favourites.map(modelKey));
  const currentKey = current && modelKey(current);
  const entries = new Map<string, ModelPickerEntry>();
  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      const ref = { provider: provider.id, model: model.id };
      const key = modelKey(ref);
      entries.set(key, {
        key,
        ref,
        name: model.name || model.id,
        providerName: provider.name,
        free: model.free,
        favourite: favouriteKeys.has(key),
      });
    }
  }
  const included = new Set<string>();
  const section = (refs: readonly ModelRef[]) =>
    refs.flatMap((ref) => {
      const key = modelKey(ref), entry = entries.get(key);
      if (!entry || included.has(key)) return [];
      included.add(key);
      return [{ ...entry, subtitle: entry.providerName }];
    });
  const groups: ModelPickerGroup[] = [
    { key: "favourites", label: "Favourites", items: section(favourites) },
    { key: "recent", label: "Recent", items: section(recent) },
  ];
  for (const provider of catalog.providers) {
    const models = provider.models.filter((model) => {
      const key = modelKey({ provider: provider.id, model: model.id });
      return !included.has(key) &&
        (model.status !== "deprecated" ||
          key === currentKey);
    }).toSorted((a, b) =>
      (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
      a.name.localeCompare(b.name)
    );
    groups.push({
      key: `provider:${provider.id}`,
      label: provider.name,
      items: models.map((model) =>
        entries.get(modelKey({ provider: provider.id, model: model.id }))!
      ),
    });
  }
  return groups.filter((group) => group.items.length);
}

/** Resolve an explicit slot, or every slot offering a persisted ModelRef. */
export function matchingSlottedKeys(
  item: SlottedModelPreference,
  sources: readonly Pick<SlottedModelCatalog, "slot">[],
  entries: ReadonlyMap<string, unknown>,
): string[] {
  if (item.slot) {
    const key = slottedModelKey(item.slot, item.model);
    return entries.has(key) ? [key] : [];
  }
  const keys: string[] = [];
  for (const source of sources) {
    const key = slottedModelKey(source.slot, item.model);
    if (entries.has(key)) keys.push(key);
  }
  return keys;
}

/** Unified U10 picker keyed by `[slot, provider, model]`, preventing adapter
 * collisions and offering a single A14 default-model row when a connected
 * adapter has no cached models yet (or a stopped container's adapter default). */
export function mergedModelGroups(
  sources: readonly SlottedModelCatalog[],
  favourites: readonly SlottedModelPreference[],
  recent: readonly SlottedModelPreference[],
  current?: { slot?: string; model?: ModelRef },
): ModelPickerGroup[] {
  if (!sources.length) return [];
  const multiple = sources.length > 1;
  const favouriteKeys = new Set(
    favourites.map((item) => slottedModelKey(item.slot, item.model)),
  );
  const legacyFavouriteKeys = new Set(
    favourites.filter((item) => !item.slot).map((item) => modelKey(item.model)),
  );
  const currentKey = current?.model
    ? slottedModelKey(current.slot, current.model)
    : undefined;
  const refCounts = new Map<string, number>();
  for (const source of sources) {
    for (const provider of source.catalog?.providers ?? []) {
      for (const model of provider.models) {
        const rk = modelKey({ provider: provider.id, model: model.id });
        refCounts.set(rk, (refCounts.get(rk) ?? 0) + 1);
      }
    }
  }
  const entries = new Map<string, ModelPickerEntry>();
  const sourceModels = new Map<
    string,
    { source: SlottedModelCatalog; hasModels: boolean }
  >();
  for (const source of sources) {
    let hasModels = false;
    for (const provider of source.catalog?.providers ?? []) {
      for (const model of provider.models) {
        hasModels = true;
        const ref = { provider: provider.id, model: model.id };
        const key = slottedModelKey(source.slot, ref);
        const collided = (refCounts.get(modelKey(ref)) ?? 0) > 1;
        const favourite = favouriteKeys.has(key) ||
          legacyFavouriteKeys.has(modelKey(ref));
        entries.set(key, {
          key,
          ref,
          name: model.name || model.id,
          providerName: provider.name,
          free: model.free,
          favourite,
          slot: source.slot,
          slotLabel: source.label,
          ...(collided ? { subtitle: source.label } : {}),
        });
      }
    }
    if (!hasModels) {
      const ref = { provider: source.slot, model: DEFAULT_MODEL_SENTINEL };
      const key = slottedModelKey(source.slot, ref);
      entries.set(key, {
        key,
        ref,
        name: source.connected
          ? `${source.label} (default model)`
          : `${source.label} (default)`,
        providerName: source.label,
        free: null,
        favourite: false,
        slot: source.slot,
        slotLabel: source.label,
        defaultOffer: true,
      });
    }
    sourceModels.set(source.slot, { source, hasModels });
  }
  const included = new Set<string>();
  const section = (items: readonly SlottedModelPreference[]) =>
    items.flatMap((item) =>
      matchingSlottedKeys(item, sources, entries).flatMap((key) => {
        const entry = entries.get(key);
        if (!entry || included.has(key)) return [];
        included.add(key);
        const subtitle = multiple && entry.slotLabel &&
            entry.providerName !== entry.slotLabel
          ? `${entry.providerName} (${entry.slotLabel})`
          : entry.providerName;
        return [{ ...entry, subtitle }];
      })
    );
  const groups: ModelPickerGroup[] = [
    { key: "favourites", label: "Favourites", items: section(favourites) },
    { key: "recent", label: "Recent", items: section(recent) },
  ];
  for (const source of sources) {
    const info = sourceModels.get(source.slot);
    if (!info?.hasModels) {
      const key = slottedModelKey(source.slot, {
        provider: source.slot,
        model: DEFAULT_MODEL_SENTINEL,
      });
      const entry = entries.get(key);
      if (entry && !included.has(key)) {
        included.add(key);
        groups.push({
          key: `slot:${source.slot}:default`,
          label: source.label,
          items: [entry],
        });
      }
      continue;
    }
    for (const provider of source.catalog?.providers ?? []) {
      const models = provider.models.filter((model) => {
        const key = slottedModelKey(source.slot, {
          provider: provider.id,
          model: model.id,
        });
        return !included.has(key) &&
          (model.status !== "deprecated" || key === currentKey);
      }).toSorted((a, b) =>
        (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
        a.name.localeCompare(b.name)
      );
      groups.push({
        key: `slot:${source.slot}:provider:${provider.id}`,
        label: multiple && provider.name !== source.label
          ? `${provider.name} (${source.label})`
          : provider.name,
        items: models.map((model) =>
          entries.get(
            slottedModelKey(source.slot, {
              provider: provider.id,
              model: model.id,
            }),
          )!
        ),
      });
    }
  }
  return groups.filter((group) => group.items.length);
}
