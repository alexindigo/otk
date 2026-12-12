// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb } from "@otk/store";
import { applicationMigrations } from "./storage/migrations.ts";

/** The shipped user-data store, also used by offline migrations. */
export function openApplicationStore(
  state: string,
  options: ConstructorParameters<typeof OtkDb>[2],
): OtkDb {
  return new OtkDb(state, applicationMigrations, options);
}
