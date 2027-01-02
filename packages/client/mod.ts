// SPDX-License-Identifier: LGPL-3.0-only
export * from "./plugins.ts";
export * from "./storage-usage.ts";
export {
  type AdapterToggleOutcome,
  type AdapterUnprovenPrompt,
  noAppliedAdapters,
  parseAdapterUnprovenFailure,
  type UnprovenAdapterInstance,
} from "./adapter-settings.ts";
export { adapterInstanceStatuses } from "./harnesses.ts";
export {
  executionAccountPlace,
  type PlaceInstanceStatus,
  placeInstanceStatuses,
  providerInstanceForPlace,
} from "./harnesses.ts";
export type { TranscriptInsertion } from "./transcript-projection.ts";
export {
  createReload,
  keyedReload,
  type Reload,
  type ReloadOwner,
  ReloadRefused,
} from "./reload.ts";
export {
  createPromptReloadReconciliation,
  durableSends,
} from "./prompt-record.ts";
export * from "./prompt-record-legacy.ts";
export { connectStorageReconciliation } from "./storage-reconciliation.ts";
export * from "./project-editor.ts";
export * from "./record-folds.ts";
export * from "./disclosure.ts";
export * from "./project-placement.ts";
export { ActivityPresence } from "./activity-presence.ts";
export {
  createWorkClock,
  type WorkChoice,
  WorkPanel,
  type WorkShown,
} from "./work-panel.ts";
export {
  type EntityFact,
  type EntityFacts,
  entityFacts,
  type EntityFactSources,
  type EntityIdentity,
  entityPillLabel,
  helperOpenLabel,
  helperPreview,
  OPEN_HELPER,
  sessionFactMetadata,
} from "./entity-facts.ts";
export {
  createLiveWork,
  helperClock,
  helperCountParts,
  helperCountsLabel,
  helperRoster,
  helperShellSummary,
  type LiveWorkOwner,
  type RunningWork,
} from "./live-work.ts";
export {
  releaseTerminalBoxes,
  TerminalBox,
  terminalBoxFor,
  type TerminalBoxMode,
  terminalRunFailureOwned,
  TERMINALS_UNAVAILABLE,
} from "./terminal-boxes.ts";
export {
  deliverTerminalText,
  eraseCount,
  normalizeRunText,
  runLabel,
  runnableText,
  TERMINAL_RUN_LABEL,
  TERMINAL_SEND_LABEL,
  terminalMenuIntent,
  terminalPasteText,
  type TerminalRun,
  type TerminalRunMode,
  type TerminalRunPhase,
  TerminalRuns,
  type TerminalRunTarget,
} from "./terminal-runs.ts";
export * from "./code-blocks.ts";
export * from "./external-tool.ts";
export {
  createNativeSources,
  type NativeSourceOwner,
  type NativeSources,
  type NativeSourceState,
} from "./native-sources.ts";
export {
  createToolDetails,
  type ToolDetailOwner,
  type ToolDetails,
  type ToolDetailState,
} from "./tool-details.ts";
export {
  compactOverflowTitle,
  fitOverflow,
  overflowPreference,
} from "./overflow.ts";
export * from "./directory-catalogs.ts";
export { type CatalogOwner, catalogReadFeedback } from "./catalog-resource.ts";
export * from "./harness-commands.ts";
export * from "./attachment-batches.ts";
export * from "./frecency-catalogs.ts";
export { registerPreferenceCommands } from "./preference-commands.ts";
export {
  createPreferenceChoices,
  type PreferenceChoices,
} from "./preference-choices.ts";
export { countLabel } from "./count.ts";
export * from "./format.ts";
export * from "./blocks-text.ts";
export * from "./progress.ts";
export * from "./paths.ts";
export * from "./project-navigation.ts";
export * from "./project-names.ts";
export * from "./project-picker.ts";
/** Framework-free OTK transport, observable state and navigation models. */
export * from "./auth.ts";
export * from "./discovery.ts";
export * from "./public-defaults.ts";
export * from "./connection.ts";
/** Test entry for peers that need to consume the browser's Inbox protocol. */
export { InboxReceiver } from "./inbox-delivery.ts";
export * from "./rpc.ts";
export * from "./task-images.ts";
export * from "./state.ts";
export * from "./providers.ts";
export * from "./reduce.ts";
export * from "./index.ts";
export * from "./session.ts";
export * from "./prompt-ledger-view.ts";
export * from "./prompt-view.ts";
export * from "./send-outcome.ts";
export { projectGroup } from "./inbox.ts";
export {
  applyAuthoritativeHeldPreview,
  boundaryReadReplacementOutcome,
  createTranscript,
  decideScreenWake,
  isClockNewer,
  isNewerReadInProgress,
  isPagingRetired,
  isPagingWaitingForNewest,
  isServerHeadNewer,
  isTranscriptBehind,
  isTranscriptResumingActive,
  isTranscriptRetryDelayCapped,
  type NewerMessagesState,
  type NewerMessagesWaitReason,
  newestCommittedWindow,
  nextOlderPageFailureError,
  type PagingOperationLike,
  type ReconciledNewerOutcome,
  reconcileNewerPage,
  type ReconcileNewerPageInput,
  type ReconcileSettledNewerInput,
  reconcileSettledNewerMessages,
  type ScreenWakeAction,
  type SettledNewerDecision,
  shouldDeferBackgroundResumeMiss,
  shouldDeferPagingForNewest,
  shouldFlushCacheNow,
  shouldFollowUpCatchup,
  shouldJoinNewestRead,
  shouldResetReadRetry,
  shouldScheduleCacheSave,
  TRANSCRIPT_READ_DEADLINE_MS,
  TRANSCRIPT_RETRY_CAP_MS,
  type TranscriptOwner,
  type TranscriptServerHead,
  type TranscriptState,
  type TranscriptSyncState,
} from "./transcript.ts";
export * from "./transcripts.ts";
export * from "./transcript-projection.ts";
export * from "./turn-path.ts";
export * from "./turn-path-collapse.ts";
export * from "./question-transcript.ts";
export * from "./activity-spans.ts";
export * from "./activity-cut.ts";
export * from "./boundaries.ts";
export * from "./transcript-interaction.ts";
export * from "./tool-failure.ts";
export * from "./message-policy.ts";
export * from "./transcript-scopes.ts";
export * from "./sidecars.ts";
export * from "./server-continuity.ts";
export * from "./server-notes.ts";
export {
  browserStorage,
  browserStorageNotice,
  type EnvironmentStorage,
  onBrowserStorageUnavailable,
  type StorageEnvironment,
  tryStorageOperation,
  type WebStorageArea,
} from "./browser-storage.ts";
export * from "./environment.ts";
export * from "./runtime.ts";
export * from "./text-size.ts";
export * from "./server-resources.ts";
export * from "./knowledge-search.ts";
export { acquireProviderInventory } from "./server-providers.ts";
export type { ProjectProjectionRow } from "./project-projection.ts";
export * from "./messages.ts";
export * from "./timeline.ts";
export * from "./permissions.ts";
export * from "./approvals.ts";
export * from "./entry-observations.ts";
export * from "./entity-state.ts";
export * from "./permission-notification.ts";
export * from "./history.ts";
export {
  type Chip,
  clearDraft,
  createDrafts,
  type Draft,
  type DraftChange,
  draftEditorDirty,
  draftHasInput,
  draftHasUnsentContent,
  type DraftRecovery,
  type Drafts,
  type DraftSendCapture,
  emptyDraft,
  recalledPromptDraft,
  replaceDraftContent,
} from "./drafts.ts";
export * from "./draft-attention.ts";
export { sendDiagnostic } from "./diagnostics.ts";
export * from "./branch-history.ts";
export * from "./branch-draft-labels.ts";
export * from "./message-presentation.ts";
export { createPresentationDeadline } from "./presentation-deadline.ts";
export * from "./saved-branch-projection.ts";
export type {
  DraftRevertCapture,
  DraftReverts,
  RevertDraft,
} from "./draft-revert.ts";
export * from "./draft-content.ts";
export * from "./draft-edits.ts";
export * from "./draft-images.ts";
export * from "./prompt-history.ts";
export * from "./prompt-selection.ts";
export * from "./composer-selection.ts";
export * from "./prompt-completion.ts";
export * from "./primary-action.ts";
export * from "./composer-submit.ts";
export * from "./interrupt-confirmation.ts";
export * from "./model-catalog.ts";
export * from "./model-groups.ts";
export * from "./model-preferences.ts";
export * from "./question-form.ts";
export { replyMessages, replyMetadata } from "./replies.ts";
export {
  createSessionUsage,
  type SessionUsageOwner,
  usageKey,
  type UsageState,
  type UsageTarget,
} from "./session-usage.ts";
export {
  type CallUsage,
  createTurnPricing,
  type PricedUsage,
  priceUsage,
  type TokenCount,
  tokenCount,
  type TurnUsage,
  turnUsage,
  type UsageCategory,
  usageCost,
  usageTokens,
} from "./usage.ts";
export * from "./navigation.ts";
export * from "./current.ts";
export * from "./commands.ts";
export * from "./notifications.ts";
export * from "./notice-center.ts";
export * from "./session-verdicts.ts";
export * from "./notification-presentation.ts";
export * from "./notification-policy.ts";
export * from "./notification-triggers.ts";
export * from "./inbox.ts";
export * from "./local-cache.ts";
export * from "./metadata-hydrator.ts";
export { createLiveClock, observeLiveSeconds, observeTime } from "./clock.ts";
export {
  projectStatusTimer,
  sidebarTimer,
  type SidebarTiming,
} from "./sidebar-timer.ts";
export * from "./tabs.ts";
export {
  publishedTaskGroups,
  type TabGroup,
  type TabGroups,
} from "./tab-groups.ts";
export * from "./session-submission.ts";
export * from "./session-actions.ts";
export * from "./session-revert.ts";
export * from "./session-rename.ts";
export * from "./inline-rename.ts";
export * from "./project-rename.ts";
export * from "./session-title.ts";
export * from "./input-guard.ts";
export * from "./shell-navigation.ts";
export * from "./task-navigation.ts";
export * from "./draft-place.ts";
export * from "./draft-catalogs.ts";
export {
  belongsToSession,
  isAttentionOp,
  welcomeCapabilities,
} from "@otk/protocol";
export { contextMeter } from "./context-meter.ts";
export {
  createTaskActions,
  createTaskPickerIntent,
  type TaskActions,
} from "./task-actions.ts";
export {
  taskBreadcrumbs,
  type TaskCrumb,
  type TrailCrumb,
  type TrailModel,
} from "./task-breadcrumbs.ts";
export {
  familySelection,
  sessionFamily,
  sessionTree,
  type SessionTreeGroup,
  type SessionTreeRow,
} from "./session-tree.ts";
export * from "./session-summary.ts";
export * from "./window.ts";
export * from "./window-layout.ts";
export * from "./reconcile-keyed.ts";
export * from "./list-scopes.ts";
export * from "./requests.ts";
export * from "./failures.ts";
export { reportOperationDiagnostic } from "./diagnostics.ts";
export * from "./failure-features.ts";
export * from "./http-requests.ts";
export {
  createSessionTree,
  type SessionListRow,
  type SessionTreeItem,
  sessionTreeView,
  snapshotSessionContents,
} from "./session-tree.ts";
export * from "./forms.ts";
export * from "./request-lifetime.ts";
export * from "./request-docks.ts";
export {
  type ProjectBranch,
  projectBranchPresentation,
  projectTree,
  projectTreeKey,
} from "./project-tree.ts";
export {
  createProjectOrderAnnouncement,
  type ProgramSectionEntry,
  projectRepository,
  projectRepositoryKey,
  projectSections,
  visibleProgramNeighbor,
  visibleProgramSections,
} from "./project-tree.ts";
export {
  type AncestorLane,
  type JunctionLane,
  laneStates,
  type NodeLane,
  type TreeLaneStates,
  treePaths,
} from "./tree-paths.ts";
export * from "./terminals.ts";
export * from "./file-paths.ts";
export * from "./file-facts.ts";
export * from "./inline-images.ts";
export * from "./local-files.ts";
export * from "./external-links.ts";
export * from "./collection-state.ts";
export {
  operationFailure,
  operationFailureNote,
  operationNotice,
  type OperationReport,
  type OperationReportPort,
  preferenceFailure,
  trackedOperationReport,
} from "./failure-features.ts";
export {
  otherExecutionScope,
  type ProgramsReplica,
  templateLabel,
} from "./programs.ts";
export {
  type DesktopBridge,
  type DesktopPort,
  desktopPort,
  type LinkOwner,
} from "./desktop-bridge.ts";
export {
  createExecutionEditor,
  type ExecutionEditor,
} from "./execution-editor.ts";
export {
  type ProjectSigning,
  type Signing,
  signingDefaultScope,
  type SigningPickerIntent,
  type SigningPickerView,
} from "./signing.ts";
export {
  createTargets,
  type TargetCapabilitiesDraft,
  type TargetCapabilityControlView,
  type TargetCapabilityKey,
  type TargetForkRowView,
  type TargetFormDraft,
  type TargetGrantView,
  type TargetOptionView,
  targetPresetResourceKey,
  type TargetRowView,
  type Targets,
  type TargetScopeChoice,
  type TargetSettingsView,
  type TargetSummaryDetail,
} from "./targets.ts";
export {
  type ExecutionIndicator,
  resolveExecutionOwnerStatus,
} from "./execution-owner.ts";
export * from "./container-drain.ts";
export type {
  PendingCreationTarget,
  PendingTaskMember,
} from "./task-navigation.ts";
