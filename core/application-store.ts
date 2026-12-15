// SPDX-License-Identifier: LGPL-3.0-only
import {
  catalogSnapshotsMigrations,
  checkoutsMigrations,
  finishesMigrations,
  frecencyMigrations,
  heldTranscriptsMigrations,
  OtkDb,
  permissionMigrations,
  pluginStorageMigrations,
  prefsMigrations,
  programsMigrations,
  projectsMigrations,
  projectTemplatesMigrations,
  promptLedgerMigrations,
  providerSignInsMigrations,
  requestsMigrations,
  savedBranchesMigrations,
  seenMigrations,
  sessionOwnersMigrations,
  sessionReferenceMigrations,
  signingMigrations,
  tasksMigrations,
} from "@otk/store";

/** The shipped user-data store, also used by offline migrations. */
export function openApplicationStore(
  state: string,
  options: ConstructorParameters<typeof OtkDb>[2],
): OtkDb {
  return new OtkDb(state, [
    prefsMigrations,
    frecencyMigrations,
    projectsMigrations,
    programsMigrations,
    checkoutsMigrations,
    signingMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    providerSignInsMigrations,
    permissionMigrations,
    sessionReferenceMigrations,
    sessionOwnersMigrations,
    requestsMigrations,
    promptLedgerMigrations,
    pluginStorageMigrations,
    savedBranchesMigrations,
    catalogSnapshotsMigrations,
    heldTranscriptsMigrations,
  ], options);
}
