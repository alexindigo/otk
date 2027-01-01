// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptPartInput, PromptReceipt } from "./adapter.ts";
import type { Call } from "./call.ts";
import type {
  ModelFact,
  NativeDirectoryFact,
  NativeProjectFact,
  NativeSourceFact,
  PromptHistoryFact,
  RequestFact,
  SelectionFact,
  SessionFact,
  WorkspaceFact,
} from "./facts.ts";
import type { SessionID } from "./ids.ts";
import type { OpenValue } from "./values.ts";

/** Draft 9 A6 rows 4-5. Unknown states do not prove admission. @implementedBy adapter */
export interface SubmissionFact extends PromptReceipt {
  /** Unknown values are omitted from the legacy receipt. */
  delivery?: OpenValue<"queue" | "steer">;
  /** An unrecognized kind makes the legacy inbox ordering unknown. */
  ahead?: readonly OpenValue<"notification" | "prompt" | "control">[];
}

/** Draft 9 A6 row 5. @implementedBy otk */
export interface CommandsRunInput {
  id: SessionID;
  correlation: string;
  command: string;
  arguments: string;
  skill?: CommandSkillChoice;
  selection?: SelectionFact;
  /** Unknown fields are unsupported. */
  selectionEdits?: readonly OpenValue<"agent" | "model" | "variant">[];
  parts?: readonly PromptPartInput[];
}

/** Draft 9 A6 row 5. @implementedBy otk */
export interface CommandSkillChoice {
  id?: string;
  name: string;
}

/** Draft 9 A6 row 5. No receipt means admission is unconfirmed. @implementedBy adapter */
export interface CommandsRunResult {
  receipt?: SubmissionFact;
  reason?: string;
}

/** Draft 9 A6 row 5. @implementedBy otk */
export interface CommandsListInput {
  id: SessionID;
}

/** Draft 9 A6 row 5. @implementedBy adapter */
export interface CommandOptionFact {
  name: string;
  skillID?: string;
  description?: string;
  aliases?: readonly string[];
  /** Absent or unrecognized sources are unknown. */
  source?: OpenValue<"server" | "mcp" | "skill" | "builtin" | "unknown">;
  action?: string;
  priority?: number;
  unavailable?: string;
  skillConflict?: string;
}

/** Draft 9 A6 row 5. @implementedBy adapter */
export interface CommandsListResult {
  items: readonly CommandOptionFact[];
}

/** Draft 9 A6 row 5. @implementedBy adapter */
export interface CommandsCapability {
  /** Draft 9 A6 row 5; legacy `commands.command`. Absent: commands hidden. */
  run?(input: CommandsRunInput, call: Call): Promise<CommandsRunResult>;
  /** Draft 9 A6 row 5; legacy `commands.listCommands`. Absent: no list. */
  list?(input: CommandsListInput, call: Call): Promise<CommandsListResult>;
}

/** Draft 9 A6 row 9, file search. @implementedBy otk */
export interface FilesFindInput {
  id: SessionID;
  query: string;
}

/** Draft 9 A6 row 9, file search. @implementedBy adapter */
export interface FileMatchFact {
  path: string;
  directory: boolean;
}

/** Draft 9 A6 row 9, file search. @implementedBy adapter */
export interface FilesFindResult {
  items: readonly FileMatchFact[];
}

/** Draft 9 A6 row 9, file search. @implementedBy adapter */
export interface FilesCapability {
  /** Draft 9 A6 row 9 (catalogs); legacy `files.findFiles`. Absent: no file search. */
  find?(input: FilesFindInput, call: Call): Promise<FilesFindResult>;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface HistoryEntryInput {
  id: SessionID;
  message: string;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryEntryResult {
  entry?: PromptHistoryFact;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface HistoryListInput {
  workspace?: WorkspaceFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryListResult {
  items: readonly PromptHistoryFact[];
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface AttachmentReference {
  message: string;
  part: string;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface UploadedAttachmentFact {
  name: string;
  mime: string;
  dataBase64: string;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface HistoryAttachmentInput {
  ref: AttachmentReference;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryAttachmentResult {
  attachment: UploadedAttachmentFact;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface HistoryAttachmentsInput {
  refs: readonly AttachmentReference[];
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryAttachmentFact extends HistoryAttachmentResult {
  ref: AttachmentReference;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryAttachmentsResult {
  items: readonly HistoryAttachmentFact[];
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface HistoryCapability {
  /** Draft 9 A6 row 8; legacy `history.entry`. Absent: no exact entry lookup. */
  entry?(input: HistoryEntryInput, call: Call): Promise<HistoryEntryResult>;
  /** Draft 9 A6 row 8; legacy `history.listHistory`. Absent: no recall list. */
  list?(input: HistoryListInput, call: Call): Promise<HistoryListResult>;
  /** Draft 9 A6 row 8; legacy `history.attachment`. Absent: no attachment read. */
  attachment?(
    input: HistoryAttachmentInput,
    call: Call,
  ): Promise<HistoryAttachmentResult>;
  /** Draft 9 A6 row 8; legacy `history.attachments`. Absent: no bulk attachment read. */
  attachments?(
    input: HistoryAttachmentsInput,
    call: Call,
  ): Promise<HistoryAttachmentsResult>;
}

/** Draft 9 A6 row 4, A12. @implementedBy otk */
export interface PromptFindSubmissionInput {
  id: SessionID;
  correlation: string;
}

/** Draft 9 A6 row 4, A12. No receipt is not proof of absence. @implementedBy adapter */
export interface PromptFindSubmissionResult {
  receipt?: SubmissionFact;
}

/** Draft 9 A6 row 4, A12. @implementedBy otk */
export interface PromptCheckSubmissionInput {
  id: SessionID;
  correlation: string;
}

/** Draft 9 A6 row 4, A12. Unknown states or presence without a receipt prove nothing. @implementedBy adapter */
export interface PromptCheckSubmissionResult {
  state: OpenValue<"present" | "absent" | "unsupported" | "unavailable">;
  receipt?: SubmissionFact;
}

/** Draft 9 A6 row 4. @implementedBy otk */
export interface PromptWithdrawInput {
  id: SessionID;
  correlation: string;
}

/** Draft 9 A6 row 4. Unknown state is unconfirmed. @implementedBy adapter */
export interface PromptWithdrawResult {
  state: OpenValue<"withdrawn" | "started" | "absent" | "unconfirmed">;
}

/** Draft 9 A6 row 4; legacy `prompt.delivery`. @implementedBy adapter */
export interface PromptDeliveryFact {
  /** Absent or unknown: after-idle. */
  queue?: OpenValue<"native" | "after-idle">;
  /** Absent: false. */
  steer?: boolean;
  /** Absent or unknown: before-handoff. */
  recall?: OpenValue<"native-pending" | "before-handoff">;
  /** Absent or unknown: session. */
  interruptScope?: OpenValue<
    "session" | "session-and-attached-work" | "session-and-task-jobs"
  >;
  /** Absent: true. */
  commandIdentity?: boolean;
  /** Absent: true. */
  shellPrompt?: boolean;
}

/** Draft 9 A6 row 6. @implementedBy otk */
export interface QuestionsListInput {
  id: SessionID;
}

/** Draft 9 A6 row 6. @implementedBy adapter */
export interface QuestionsListResult {
  items: readonly RequestFact[];
}

/** Draft 9 A6 row 6. @implementedBy otk */
export interface QuestionsAnswerInput {
  requestID: string;
  /** Omitted answers dismiss the question. */
  answers?: readonly (readonly string[])[];
}

/** Draft 9 A6 row 6. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface QuestionsAnswerResult {}

/** Draft 9 A6 row 6. @implementedBy adapter */
export interface QuestionsCapability {
  /** Draft 9 A6 row 6; legacy `questions.listQuestions`. Absent: nothing asked. */
  list?(input: QuestionsListInput, call: Call): Promise<QuestionsListResult>;
  /** Draft 9 A6 row 6; legacy `questions.answerQuestion`. Absent: cannot answer. */
  answer?(
    input: QuestionsAnswerInput,
    call: Call,
  ): Promise<QuestionsAnswerResult>;
}

/** Draft 9 A6 row 7. @implementedBy otk */
export interface SessionsRenameInput {
  id: SessionID;
  title: string;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
export interface SessionsRenameResult {
  session: SessionFact;
}

/** Draft 9 A6 row 7. @implementedBy otk */
export interface SessionsRemoveInput {
  id: SessionID;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface SessionsRemoveResult {}

/** Draft 9 A6 row 7. @implementedBy otk */
export interface SessionsForkInput {
  id: SessionID;
  /** Inclusive message boundary; absent forks the visible conversation. */
  through?: string;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
export interface SessionsForkResult {
  session: SessionFact;
}

/** Draft 9 A6 row 7. @implementedBy otk */
export interface SessionsCompactInput {
  id: SessionID;
  /** Fallback only; compaction never changes the applied selection. */
  model: ModelFact;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface SessionsCompactResult {}

/** Draft 9 A6 row 7. @implementedBy otk */
export interface SessionsArchiveInput {
  id: SessionID;
  archived: boolean;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
export interface SessionsArchiveResult {
  session: SessionFact;
}

/** Draft 9 A6 row 7. @implementedBy adapter */
export interface SessionsActionsCapability {
  /** Draft 9 A6 row 7; legacy `sessionActions.rename`. Absent: rename hidden. */
  rename?(
    input: SessionsRenameInput,
    call: Call,
  ): Promise<SessionsRenameResult>;
  /** Draft 9 A6 row 7; legacy `sessionActions.remove`. Absent: remove hidden. */
  remove?(
    input: SessionsRemoveInput,
    call: Call,
  ): Promise<SessionsRemoveResult>;
  /** Draft 9 A6 row 7; legacy `sessionActions.fork`. Absent: fork hidden. */
  fork?(input: SessionsForkInput, call: Call): Promise<SessionsForkResult>;
  /** Draft 9 A6 row 7; legacy `sessionActions.compact`. Absent: compact hidden. */
  compact?(
    input: SessionsCompactInput,
    call: Call,
  ): Promise<SessionsCompactResult>;
  /** Draft 9 A6 row 7; legacy `sessionArchive.archive`. Absent: archive hidden. */
  archive?(
    input: SessionsArchiveInput,
    call: Call,
  ): Promise<SessionsArchiveResult>;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface RevertInput {
  id: SessionID;
  message: string;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertResult {
  session: SessionFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertCapability {
  /** Draft 9 A6 row 8; legacy `revert.revert`. Absent: no history-only stage. */
  revert?(input: RevertInput, call: Call): Promise<RevertResult>;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface RevertCodeInput {
  id: SessionID;
  message: string;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertCodeResult {
  session: SessionFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertCodeCapability {
  /** Draft 9 A6 row 8; legacy `revertCode.revert`. Absent: no stage with file rollback. */
  revert?(input: RevertCodeInput, call: Call): Promise<RevertCodeResult>;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface RestoreInput {
  id: SessionID;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RestoreResult {
  session: SessionFact;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface RestoreSettleInput {
  id: SessionID;
  after: number;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RestoreSettleResult {
  session: SessionFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RestoreCapability {
  /** Draft 9 A6 row 8; legacy `restore.restore`. Absent: restore hidden. */
  restore?(input: RestoreInput, call: Call): Promise<RestoreResult>;
  /** Draft 9 A6 row 8; legacy `restore.settle`. Read-only; absent: no settlement read. */
  settle?(input: RestoreSettleInput, call: Call): Promise<RestoreSettleResult>;
}

/** Draft 9 A6 row 5. @implementedBy otk */
export interface ShellRunInput {
  id: SessionID;
  correlation: string;
  command: string;
  selection?: SelectionFact;
}

/** Draft 9 A6 row 5. No receipt means admission is unconfirmed. @implementedBy adapter */
export interface ShellRunResult {
  receipt?: SubmissionFact;
  reason?: string;
}

/** Draft 9 A6 row 5. @implementedBy adapter */
export interface ShellCapability {
  /** Draft 9 A6 row 5; legacy `shell.shell`. Absent: shell hidden. */
  run?(input: ShellRunInput, call: Call): Promise<ShellRunResult>;
}

/** Draft 9 A6 row 5. @implementedBy otk */
export interface ShellTerminateInput {
  id: SessionID;
  shellID: string;
}

/** Draft 9 A6 row 5. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ShellTerminateResult {}

/** Draft 9 A6 row 5. @implementedBy adapter */
export interface ShellTerminateCapability {
  /** Draft 9 A6 row 5; legacy `shell.terminate.terminate`. Absent: no targeted interrupt. */
  terminate?(
    input: ShellTerminateInput,
    call: Call,
  ): Promise<ShellTerminateResult>;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface ImagesCursor extends AttachmentReference {
  sequence: number;
}

/** Draft 9 A6 row 8. Unrecognized input sources are unsupported. @implementedBy otk */
export interface ImagesListInput {
  id: SessionID;
  before?: ImagesCursor;
  source: OpenValue<"attached" | "tool">;
  filter?: string;
  limit: number;
}

/** Draft 9 A6 row 8. Unknown image sources are not legacy gallery items. @implementedBy adapter */
export interface ImageFact extends AttachmentReference {
  source: OpenValue<"attached" | "tool">;
  name: string;
  mime: string;
  size?: number;
  path?: string;
  tool?: string;
  agent?: string;
  text?: string;
  created: number;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface ImagesListResult {
  items: readonly ImageFact[];
  count: number;
  complete: boolean;
  cursor?: ImagesCursor;
  unsupported?: true;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface ImagesAttachmentInput {
  id: SessionID;
  ref: AttachmentReference;
  maxBytes: number;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface ImagesAttachmentResult {
  attachment?: UploadedAttachmentFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface ImagesCapability {
  /** Draft 9 A6 row 8; legacy `images.list`. Absent: gallery hidden. */
  list?(input: ImagesListInput, call: Call): Promise<ImagesListResult>;
  /** Draft 9 A6 row 8; legacy `images.attachment`. Absent: no attachment read. */
  attachment?(
    input: ImagesAttachmentInput,
    call: Call,
  ): Promise<ImagesAttachmentResult>;
}

/** Draft 9 A6 row 8. @implementedBy otk */
export interface SourceReadInput {
  id: SessionID;
  ref: string;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface NativeSourceViewFact extends NativeSourceFact {
  preview: string;
  bytes: number;
  truncated: boolean;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface SourceReadResult {
  source: NativeSourceViewFact;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface SourceCapability {
  /** Draft 9 A6 row 8; legacy `source.getSource`. Absent: no exact source view. */
  read?(input: SourceReadInput, call: Call): Promise<SourceReadResult>;
}

/** Draft 9 A6 row 11. @implementedBy otk */
export interface ProjectsNativeReadInput {
  workspace: WorkspaceFact;
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface ProjectColorFact {
  value: string;
  label: string;
  color: string;
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface ProjectEditHintFact {
  variable: string;
  description: string;
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface NativeProjectSettingsFact {
  project: NativeProjectFact;
  workspace: WorkspaceFact;
  iconSource?: string;
  values: Readonly<Record<string, string>>;
  /** Known: name, icon, color, startScript. Unknown fields are not editable by the legacy reader. */
  fields: readonly OpenValue<"name" | "icon" | "color" | "startScript">[];
  colors?: readonly ProjectColorFact[];
  hints?: readonly ProjectEditHintFact[];
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface ProjectsNativeReadResult {
  settings: NativeProjectSettingsFact;
}

/** Draft 9 A6 row 11. Unknown fields must be rejected rather than silently dropped. @implementedBy otk */
export interface ProjectsNativeEditInput {
  workspace: WorkspaceFact;
  projectID: string;
  patch: Readonly<Record<string, string>>;
  expected?: Readonly<Record<string, string>>;
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface ProjectsNativeEditResult {
  settings: NativeProjectSettingsFact;
}

/** Full native inventory read. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional input fields are optional.
export interface NativeProjectListInput {}

/** Native scope facts, not OTK placement. @implementedBy adapter */
export interface NativeProjectListResult {
  projects: NativeProjectFact[];
  directories: NativeDirectoryFact[];
}

/** Draft 9 A6 row 11. @implementedBy adapter */
export interface ProjectsNativeCapability {
  /** Draft 9 A6 row 11; legacy `projectEdit.read`. Absent: projects from workspaces. */
  read?(
    input: ProjectsNativeReadInput,
    call: Call,
  ): Promise<ProjectsNativeReadResult>;
  /** Draft 9 A6 row 11; legacy `projectEdit.prepare`. Check `expected` at effect time. Absent: no native edit. */
  edit?(
    input: ProjectsNativeEditInput,
    call: Call,
  ): Promise<ProjectsNativeEditResult>;
  /** When absent, failed placement leaves project authority unknown. */
  list?(
    input: NativeProjectListInput,
    call: Call,
  ): Promise<NativeProjectListResult>;
}

/** Draft 9 A6 row 12. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional input fields are optional.
export interface ActiveSessionsInput {}

/** Draft 9 A6 row 12. @implementedBy adapter */
export interface ActiveSessionsResult {
  count: number;
}

/** Draft 9 A6 row 12. @implementedBy adapter */
export interface ActivityCapability {
  /** Draft 9 A6 row 12; legacy `activeSessions` lifecycle probe. Absent: no count-based idleness proof. */
  activeSessions?(
    input: ActiveSessionsInput,
    call: Call,
  ): Promise<ActiveSessionsResult>;
}

/** Draft 9 A6 row 13. @implementedBy otk */
export interface ModelsWarmInput {
  id: SessionID;
  workspace: WorkspaceFact;
}

/** Draft 9 A6 row 13. @implementedBy adapter */
export interface ModelsWarmResult {
  leaseID: string;
}

/** Draft 9 A6 row 13. @implementedBy otk */
export interface ModelsWarmReleaseInput {
  leaseID: string;
}

/** Draft 9 A6 row 13. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ModelsWarmReleaseResult {}

/** Draft 9 A6 row 13. @implementedBy adapter */
export interface ModelsWarmCapability {
  /** Draft 9 A6 row 13; legacy `warmSelectedModels`. Absent: no warming. */
  warm?(input: ModelsWarmInput, call: Call): Promise<ModelsWarmResult>;
  /** Draft 9 A6 row 13; legacy `warmSelectedModels` disposer. Absent: no warming lease. */
  release?(
    input: ModelsWarmReleaseInput,
    call: Call,
  ): Promise<ModelsWarmReleaseResult>;
}

/** Exact native transcript/tree fingerprint checked across transfer handoff. @implementedBy adapter */
export interface SessionTransferWitness {
  messageCount: number;
  lastMessageID: string | null;
  timeUpdated: number;
  childIDs: readonly string[];
}

/** Native session summary returned when enumerating a live instance. @implementedBy adapter */
export interface NativeSessionSummary {
  id: string;
  parentID?: string;
  directory: string;
  title?: string;
  timeCreated: number;
  timeUpdated: number;
  archived?: boolean;
}

/** Available provider/model entry with its supported effort/variant names. @implementedBy adapter */
export interface AvailableModelEntry {
  provider: string;
  model: string;
  variants: readonly string[];
}

/** Input for listing live native sessions on an instance. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional input fields are optional.
export interface SessionTransferListInput {}

/** Result of listing live native sessions on an instance. @implementedBy adapter */
export interface SessionTransferListResult {
  items: readonly NativeSessionSummary[];
}

/** Input for checking quiescence, effective selection and witness of one session. @implementedBy otk */
export interface SessionQuiescenceInput {
  sessionID: string;
}

/** Native quiescence, effective selection and witness for one session. @implementedBy adapter */
export interface SessionQuiescenceResult {
  idle: boolean;
  blocked: boolean;
  reason?: string;
  directory: string;
  parentID?: string;
  effectiveSelection: SelectionFact;
  witness: SessionTransferWitness;
}

/** Input for reading available provider/model/variant entries for a directory. @implementedBy otk */
export interface SessionAvailableModelsInput {
  directory: string;
}

/** Available provider/model entries on a target instance. @implementedBy adapter */
export interface SessionAvailableModelsResult {
  items: readonly AvailableModelEntry[];
}

/** Input for exporting one native session payload. @implementedBy otk */
export interface SessionExportInput {
  sessionID: string;
}

/** Exported session payload together with its directory and witness. @implementedBy adapter */
export interface SessionExportResult {
  payload: unknown;
  directory: string;
  witness: SessionTransferWitness;
}

/** Typed classification of one session import attempt on a target instance. */
export type SessionImportOutcome = OpenValue<
  | "imported"
  | "conflict-existing"
  | "conflict-message"
  | "rejected"
  | "unknown"
>;

/** Input for importing one exported session onto a target instance. @implementedBy otk */
export interface SessionImportInput {
  sessionID: string;
  payload: unknown;
  directory: string;
}

/** Result of importing one exported session onto a target instance. @implementedBy adapter */
export interface SessionImportResult {
  outcome: SessionImportOutcome;
  reason?: string;
}

/** Input for exporting a private upgrade handoff. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional input fields are optional.
export interface CredentialExportInput {}

/** An absent payload means the source has no saved credentials. @implementedBy adapter */
export interface CredentialExportResult {
  payload?: unknown;
}

/** In-memory only: OTK must never store or report the payload. @implementedBy otk */
export interface CredentialImportInput {
  payload: unknown;
}

/** Input for removing an unowned target copy after failed/cancelled transfer. @implementedBy otk */
export interface SessionRemoveUnownedCopyInput {
  sessionID: string;
}

/** Result of removing an unowned target copy. @implementedBy adapter */
export interface SessionRemoveUnownedCopyResult {
  removed: boolean;
}

/** Adapter-owned session export/import, quiescence and catalog checks. @implementedBy adapter */
export interface SessionTransferCapability {
  listNativeSessions?(
    input: SessionTransferListInput,
    call: Call,
  ): Promise<SessionTransferListResult>;
  quiescence?(
    input: SessionQuiescenceInput,
    call: Call,
  ): Promise<SessionQuiescenceResult>;
  availableModels?(
    input: SessionAvailableModelsInput,
    call: Call,
  ): Promise<SessionAvailableModelsResult>;
  exportSession?(
    input: SessionExportInput,
    call: Call,
  ): Promise<SessionExportResult>;
  importSession?(
    input: SessionImportInput,
    call: Call,
  ): Promise<SessionImportResult>;
  /** Private upgrade handoff. No payload means the source has no saved credentials. */
  exportCredentials?(
    input: CredentialExportInput,
    call: Call,
  ): Promise<CredentialExportResult>;
  /** Private upgrade handoff. The payload must never be stored or reported by OTK. */
  importCredentials?(
    input: CredentialImportInput,
    call: Call,
  ): Promise<void>;
  removeUnownedCopy?(
    input: SessionRemoveUnownedCopyInput,
    call: Call,
  ): Promise<SessionRemoveUnownedCopyResult>;
}

/** Explicit wake/resume of an idle session's pending native inbox. @implementedBy otk */
export interface SessionQueueResumeInput {
  id: SessionID;
}

/** Typed outcome of an explicit queue resume attempt. */
export type SessionQueueResumeOutcome = OpenValue<
  "resumed" | "already-running" | "empty"
>;

/** Explicit queue resume result. @implementedBy adapter */
export interface SessionQueueResumeResult {
  outcome: SessionQueueResumeOutcome;
}

/** Explicit queue control for adapters with a durable native inbox. @implementedBy adapter */
export interface SessionQueueCapability {
  /** Wake an idle session so pending native inbox work can drain. Absent: no explicit queue resume. */
  resume?(
    input: SessionQueueResumeInput,
    call: Call,
  ): Promise<SessionQueueResumeResult>;
}
