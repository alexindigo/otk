// SPDX-License-Identifier: LGPL-3.0-only
import {
  legacyPromptCapabilities,
  type PromptCapabilities,
} from "./capabilities/prompt.ts";
import {
  legacyShellCapabilities,
  type ShellCapabilities,
} from "./capabilities/shell.ts";
import {
  type CommandsCapabilities,
  legacyCommandsCapabilities,
} from "./capabilities/commands.ts";
import {
  type HistoryCapabilities,
  legacyHistoryCapabilities,
} from "./capabilities/history.ts";
import {
  type FilesCapabilities,
  legacyFilesCapabilities,
} from "./capabilities/files.ts";
import {
  type AgentsCapabilities,
  legacyAgentsCapabilities,
} from "./capabilities/agents.ts";
import type { ModelsCapabilities } from "./capabilities/models.ts";
import type { SessionActionsCapabilities } from "./capabilities/session-actions.ts";
import type { SessionQueueCapabilities } from "./capabilities/session-queue.ts";
import type { UsageCapabilities } from "./capabilities/usage.ts";
import type { SessionTransferCapabilities } from "./capabilities/session-transfer.ts";
import type { SourceCapabilities } from "./capabilities/source.ts";
import type { RestoreCapabilities } from "./capabilities/restore.ts";
import type { DigestsCapabilities } from "./capabilities/digests.ts";
import type { CatalogsCapabilities } from "./catalogs.ts";
import type { FormsCapabilities } from "./capabilities/forms.ts";
import type { SavedBranchesCapabilities } from "./saved-branches.ts";
import type { ProjectEditCapabilities } from "./project-edit.ts";
import type { ProvidersCapabilities } from "./providers.ts";
import type { CallbacksCapabilities } from "./callbacks.ts";
import type { TerminalCapabilities } from "./terminals.ts";
import type { ImagesCapabilities } from "./task-images.ts";
import type { PluginsCapabilities } from "./plugins.ts";
import {
  legacyResourcesCapabilities,
  type ResourcesCapabilities,
} from "./capabilities/resources.ts";
import {
  legacyPermissionsCapabilities,
  type PermissionsCapabilities,
} from "./capabilities/permissions.ts";
import {
  legacyQuestionsCapabilities,
  type QuestionsCapabilities,
} from "./capabilities/questions.ts";
import {
  legacyRevertCapabilities,
  type RevertCapabilities,
} from "./capabilities/revert.ts";

/** Open feature-owned operation contracts; extensions augment this interface. */
export interface CapabilityContracts
  extends
    PromptCapabilities,
    ShellCapabilities,
    CommandsCapabilities,
    HistoryCapabilities,
    FilesCapabilities,
    AgentsCapabilities,
    ModelsCapabilities,
    SessionActionsCapabilities,
    SessionQueueCapabilities,
    UsageCapabilities,
    SourceCapabilities,
    ResourcesCapabilities,
    PermissionsCapabilities,
    QuestionsCapabilities,
    FormsCapabilities,
    RevertCapabilities,
    RestoreCapabilities,
    DigestsCapabilities,
    CatalogsCapabilities,
    SavedBranchesCapabilities,
    ProjectEditCapabilities,
    ProvidersCapabilities,
    CallbacksCapabilities,
    TerminalCapabilities,
    ImagesCapabilities,
    SessionTransferCapabilities,
    PluginsCapabilities {}
export type CapabilityName = Extract<keyof CapabilityContracts, string>;
export type Capabilities = Partial<CapabilityContracts>;

/** Advertise actual implementations, never a separately maintained name list. */
export function capabilityNames(
  capabilities: Readonly<Capabilities>,
): CapabilityName[] {
  return Object.entries(capabilities)
    .filter(([, capability]) => capability != null)
    .map(([name]) => name as CapabilityName);
}

// Owners contribute compatibility names for missing advertisements. Extensions
// require an explicit advertisement and are never implicitly available.
export const legacyCapabilities: readonly CapabilityName[] = Object.freeze([
  ...legacyPromptCapabilities,
  ...legacyShellCapabilities,
  ...legacyCommandsCapabilities,
  ...legacyHistoryCapabilities,
  ...legacyFilesCapabilities,
  ...legacyAgentsCapabilities,
  ...legacyResourcesCapabilities,
  ...legacyPermissionsCapabilities,
  ...legacyQuestionsCapabilities,
  ...legacyRevertCapabilities,
]);

export type {
  PromptCapability,
  PromptDeliveryCapability,
} from "./capabilities/prompt.ts";
export { localPromptDelivery } from "./capabilities/prompt.ts";
export type { ShellCapability } from "./capabilities/shell.ts";
export type { CommandsCapability } from "./capabilities/commands.ts";
export type {
  HistoryAttachment,
  HistoryAttachmentRef,
  HistoryCapability,
} from "./capabilities/history.ts";
export type { FilesCapability } from "./capabilities/files.ts";
export type { AgentsCapability } from "./capabilities/agents.ts";
export type { ModelsCapability } from "./capabilities/models.ts";
export type { DigestsCapability, DigestScope } from "./capabilities/digests.ts";
export type { UsageCapability } from "./capabilities/usage.ts";
export type { SourceCapability } from "./capabilities/source.ts";
export type { ResourcesCapability } from "./capabilities/resources.ts";
export type { PermissionsCapability } from "./capabilities/permissions.ts";
export type { QuestionsCapability } from "./capabilities/questions.ts";
export type { FormsCapability } from "./capabilities/forms.ts";
export type {
  RevertCapability,
  RevertCommitCapability,
} from "./capabilities/revert.ts";
export type { RestoreCapability } from "./capabilities/restore.ts";
export type { SessionActionsCapability } from "./capabilities/session-actions.ts";
export type {
  SessionQueueCapability,
  SessionQueueResumeOutcome,
  SessionQueueResumeResult,
} from "./capabilities/session-queue.ts";
export type {
  AvailableModelEntry,
  NativeSessionSummary,
  SessionExportResult,
  SessionImportOutcome,
  SessionImportResult,
  SessionQuiescenceResult,
  SessionTransferCapabilities,
  SessionTransferCapability,
  SessionTransferWitness,
} from "./capabilities/session-transfer.ts";
