// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { CatalogSnapshots } from "@otk/contract";
import type { DirectoryCatalogSnapshots } from "@otk/harness";
import type { CatalogSnapshots as CatalogSnapshotStore } from "@otk/store";

/** Bind the existing payload format to one instance for legacy and hosted adapters. */
export function directoryCatalogSnapshots(
  store: CatalogSnapshotStore,
  instance: string,
): DirectoryCatalogSnapshots {
  return {
    read(directory, kind) {
      const saved = store.read(instance, directory, kind);
      return saved === undefined ? undefined : parseJson(saved);
    },
    save(directory, kind, value) {
      store.save(instance, directory, kind, JSON.stringify(value));
    },
  };
}

/** The portable agent/model facts match the existing payload without a migration. */
export function hostedCatalogSnapshots(
  namespace: DirectoryCatalogSnapshots,
): CatalogSnapshots {
  return {
    read: ({ directory, kind }) => namespace.read(directory, kind),
    save: ({ directory, kind, value }) =>
      namespace.save(directory, kind, value),
  };
}
