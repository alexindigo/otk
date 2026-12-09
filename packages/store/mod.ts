// SPDX-License-Identifier: LGPL-3.0-only
/** SQLite storage and caller-composed feature migrations, without app policy. */
export { OtkDb, type StoreWrite } from "./db.ts";
export {
  DurableStore,
  type WriterLane,
  type WriterPublication,
} from "./durable-store.ts";
export { type StoreQueries, WalReader } from "./wal-reader.ts";
export { readProgramContainerSetting } from "./features/programs.ts";
export type { CheckoutWrite } from "./features/checkouts.ts";
export {
  type RequestWriteCommands,
  requestWriteRegistry,
} from "./features/request-commands.ts";
export { runWriterWorker, type WriterRegistry } from "./writer-runner.ts";
export {
  type StartupHistoryCommand,
  writeStartupHistory,
} from "./features/startup-history.ts";
export {
  type LedgerInput,
  type LedgerRow,
  promptLedgerMigrations,
  PromptLedgerReads,
  PromptLedgerStore,
  type StoredLedgerState,
} from "./features/prompt-ledger.ts";
export { PromptLedgerFiles } from "./features/prompt-ledger-files.ts";
export {
  type BranchScope,
  type BranchSummary,
  SavedBranches,
  savedBranchesMigrations,
} from "./features/saved-branches.ts";
export {
  processStorage,
  StorageAvailability,
  StorageFailure,
  storageProblem,
} from "./availability.ts";
export type { StorageProblem, StorageStatus } from "./availability.ts";
export {
  pluginStorageMigrations,
  type PluginStorageMutation,
  pluginStorageNamespace,
  PluginStore,
} from "./features/plugin-storage.ts";
export {
  type PluginCatalogWriteCommands,
  pluginCatalogWriteRegistry,
} from "./features/plugin-catalog-commands.ts";
export {
  type KeyPolicy,
  MAX_METADATA_KEY,
  validateKey,
} from "./features/metadata.ts";
export {
  type ReceiptKey,
  requestReadProjections,
  type RequestRecord,
  Requests,
  requestsMigrations,
} from "./features/requests.ts";
export { digestMigrations } from "./features/digest.ts";
export { DigestDb, DigestStore, digestTurnCursor } from "./digest.ts";
export type {
  DigestBookkeepingRecord,
  DigestCommit,
  DigestHelperRecord,
  DigestPersistence,
  DigestSessionRecord,
  DigestTurnRecord,
  DigestUsageRecord,
} from "./digest.ts";
export { sessionReferenceMigrations } from "./features/session-references.ts";
export {
  readSessionOwner,
  readSessionPlacement,
  SessionOwners,
  sessionOwnersMigrations,
} from "./features/session-owners.ts";
export {
  type CheckoutAuthority,
  type CheckoutRecord,
  type CheckoutRemote,
  type CheckoutRemoteAnchor,
  Checkouts,
  checkoutsMigrations,
} from "./features/checkouts.ts";
export type { FeatureMigrations, Migration } from "./migrations.ts";
export {
  type ProjectChange,
  type ProjectRecord,
  Projects,
  projectsMigrations,
} from "./features/projects.ts";
export {
  type TaskChange,
  type TaskRecord,
  Tasks,
  tasksMigrations,
} from "./features/tasks.ts";
export { Seen, type SeenChange, seenMigrations } from "./features/seen.ts";
export {
  type FinishChange,
  Finishes,
  finishesMigrations,
  readFinishTime,
  readFinishTimes,
  readFinishTokens,
} from "./features/finishes.ts";
export {
  type PermissionChange,
  permissionMigrations,
  type PermissionRecord,
  PermissionStore,
} from "./features/permissions.ts";
export {
  ProjectTemplates,
  projectTemplatesMigrations,
  type TemplateChange,
} from "./features/project-templates.ts";
export {
  Prefs,
  prefsMigrations,
  type PrefsOptions,
  readRetiredPreference,
} from "./features/prefs.ts";
export {
  Frecency,
  FRECENCY_RETENTION,
  type FrecencyEntry,
  frecencyMigrations,
  type FrecencyOptions,
} from "./features/frecency.ts";
export { ProjectOrderStore } from "./features/project-order.ts";
export {
  type ContainerPathOverride,
  ContainerPathsStore,
  type ContainerPathTarget,
  programsMigrations,
  ProgramStore,
} from "./features/programs.ts";
export {
  type SigningKeyRecord,
  signingMigrations,
  type SigningSourceRecord,
  SigningStore,
} from "./features/signing.ts";
export * from "./features/catalog-snapshots.ts";
export * from "./features/held-transcripts.ts";
export * from "./features/session-directory.ts";
export * from "./features/provider-signins.ts";
