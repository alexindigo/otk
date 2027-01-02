// SPDX-License-Identifier: LGPL-3.0-only
/** SQLite storage and caller-composed feature migrations, without app policy. */
export { OtkDb, type StoreWrite } from "./db.ts";
export {
  measureSqliteFiles,
  measureSqliteFileSizes,
  type SqliteFileSizes,
  type SqliteStorageStats,
  writeExistingDatabase,
  WRITER_AUTOCHECKPOINT_BACKSTOP,
} from "./sqlite.ts";
export {
  type CheckpointConfig,
  type CheckpointDrainResult,
  type CheckpointLease,
  type CheckpointReadyInfo,
  type CheckpointResult,
  type CheckpointStats,
  type CheckpointWorkerError,
  SharedCheckpointRegistry,
  WalCheckpointController,
} from "./wal-checkpoint.ts";
export {
  adapterSettingsMigrations,
  AdapterSettingsStore,
} from "./features/adapter-settings.ts";
export {
  type LedgerInput,
  type LedgerRow,
  type PeerPromptOrigin,
  type PluginPromptAutomation,
  type PluginPromptOrigin,
  promptLedgerMigrations,
  PromptLedgerStore,
  type StoredLedgerState,
  type StoredPromptOrigin,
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
  sqliteBusyError,
  sqlitePrimaryCode,
  StorageAvailability,
  StorageFailure,
  storageProblem,
} from "./availability.ts";
export type { StorageProblem, StorageStatus } from "./availability.ts";
export {
  type PluginDataBatchOp,
  type PluginDataBatchResult,
  type PluginDataRecord,
  type PluginDataScope,
  pluginStorageMigrations,
  PluginStore,
} from "./features/plugin-storage.ts";
export {
  type PluginControl,
  type PluginEffect,
  type PluginPolicy,
  pluginPolicyMigrations,
  PluginPolicyStore,
  type PluginSource,
} from "./features/plugin-policy.ts";
export {
  type KeyPolicy,
  MAX_METADATA_KEY,
  validateKey,
} from "./features/metadata.ts";
export {
  type ReceiptKey,
  type RequestRecord,
  Requests,
  requestsMigrations,
} from "./features/requests.ts";
export { digestMigrations } from "./features/digest.ts";
export {
  DigestDb,
  DigestStore,
  digestTurnCursor,
  digestWorkerDbOptions,
} from "./digest.ts";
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
  projectStatusMigrations,
  ProjectStatusStore,
  type StoredProjectStatus,
} from "./features/project-status.ts";
export {
  bumpTaskVersion,
  readTaskVersions,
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
  type PersistedDeliveryReceipt,
} from "./features/finishes.ts";
export {
  DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST,
  DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH,
  isPrunableSettledActivity,
  type PermissionActivityPruneCandidate,
  type PermissionActivityPruneOptions,
  type PermissionActivityPruneResult,
  type PermissionActivityRetentionPolicy,
  type PermissionChange,
  type PermissionJournalState,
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
  profileInstancesMigrations,
  ProfileInstancesStore,
} from "./features/profile-instances.ts";
export {
  placeEpochsMigrations,
  PlaceEpochsStore,
} from "./features/place-epochs.ts";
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
  type SigningSshHostRecord,
  SigningStore,
} from "./features/signing.ts";
export * from "./features/catalog-snapshots.ts";
export * from "./features/container-drains.ts";
export * from "./features/held-transcripts.ts";
export * from "./features/image-roots.ts";
export * from "./features/session-directory.ts";
export * from "./features/provider-signins.ts";
export {
  computeTargetsMigrations,
  ComputeTargetsStore,
  type ListForksFilter,
  type ReserveForkIntentInput,
  type ReserveForkIntentResult,
  type StoredComputeTarget,
  type StoredForkState,
  type StoredTargetFork,
  type StoredTargetMode,
  type StoredTargetScope,
  type StoredTargetScopeGrant,
  type StoredTargetScopeKind,
  type StoredTargetUpsertInput,
} from "./features/compute-targets.ts";
