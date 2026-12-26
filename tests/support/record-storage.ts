// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
export { legacyRecordStorage } from "../../core/reports/legacy-record-storage.ts";

/** Open the real host record store for upgrade, reopen and namespace tests. */
export function testPluginRecords(root: string) {
  const db = new OtkDb(root, [pluginStorageMigrations], { busyms: 1000 });
  return {
    store: new PluginStore(db),
    close() {
      return db.close();
    },
  };
}
