// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterSettingsStore } from "@otk/store";
import type { ServiceConfig } from "./config/schema.ts";

type Config = ServiceConfig["adapters"];

export function resolveAdapterEnabled(
  kind: string,
  cfg: Config,
  saved: ReadonlyMap<string, boolean>,
): boolean {
  return cfg.override ? cfg.enabled.includes(kind) : saved.get(kind) ?? false;
}

/** A complete set of rows (including off choices) also records a fresh start. */
export async function firstStartAdapterSettings(
  store: AdapterSettingsStore,
  cfg: Config,
  kinds: readonly string[],
  upgradeEvidence: () => Promise<ReadonlySet<string>>,
): Promise<ReadonlyMap<string, boolean>> {
  const saved = store.list();
  if (cfg.override || saved.size) return saved;
  const used = await upgradeEvidence();
  const initial = new Map<string, boolean>();
  for (const kind of kinds) initial.set(kind, used.has(kind));
  return store.initialize(initial, Date.now());
}
