// SPDX-License-Identifier: LGPL-3.0-only
import {
  Frecency,
  frecencyMigrations,
  Prefs,
  prefsMigrations,
  Requests,
  requestsMigrations,
  type RequestWriteCommands,
  requestWriteRegistry,
  runWriterWorker,
} from "@otk/store";
import { frecencyOptions } from "../../../../core/features/frecency.ts";
import { prefsOptions } from "../../../../core/features/prefs.ts";
import {
  type PreferenceCompletionCommands,
  preferenceCompletionRegistry,
} from "../../../../core/storage/preference-commands.ts";

runWriterWorker<PreferenceCompletionCommands & RequestWriteCommands>({
  migrations: [prefsMigrations, frecencyMigrations, requestsMigrations],
  registry(db) {
    const requests = new Requests(db);
    return {
      ...requestWriteRegistry(requests),
      ...preferenceCompletionRegistry(
        new Prefs(db, prefsOptions),
        new Frecency(db, frecencyOptions),
        requests,
      ),
    };
  },
});
