// SPDX-License-Identifier: LGPL-3.0-only
import type { WriterRegistry } from "../writer-runner.ts";
import type { CatalogSnapshots } from "./catalog-snapshots.ts";
import type { PluginStorageMutation, PluginStore } from "./plugin-storage.ts";

/** Compose with a worker-local store; requests carry data, never authority or callbacks. */
export type PluginCatalogWriteCommands = {
  "pluginStorage.put": {
    input: { namespace: string; key: string; value: string };
    result: undefined;
  };
  "pluginStorage.remove": {
    input: { namespace: string; key: string };
    result: undefined;
  };
  "pluginStorage.batch": {
    input: { namespace: string; operations: readonly PluginStorageMutation[] };
    result: undefined;
  };
  "catalogSnapshots.save": {
    input: {
      instance: string;
      directory: string;
      kind: "agents" | "models";
      payload: string;
    };
    result: undefined;
  };
};

export function pluginCatalogWriteRegistry(
  plugins: PluginStore,
  snapshots: CatalogSnapshots,
): WriterRegistry<PluginCatalogWriteCommands> {
  return {
    "pluginStorage.put": function putPluginValue(
      { namespace, key, value },
      tx,
    ) {
      plugins.put(namespace, key, value, tx);
      return undefined;
    },
    "pluginStorage.remove": function removePluginValue({ namespace, key }, tx) {
      plugins.remove(namespace, key, tx);
      return undefined;
    },
    "pluginStorage.batch": function applyPluginStorageBatch(
      { namespace, operations },
      tx,
    ) {
      plugins.batch(namespace, operations, tx);
      return undefined;
    },
    "catalogSnapshots.save": function saveCatalogSnapshot(
      { instance, directory, kind, payload },
      tx,
    ) {
      snapshots.save(instance, directory, kind, payload, tx);
      return undefined;
    },
  };
}
