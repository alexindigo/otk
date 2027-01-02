// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type {
  CatalogModelCostFact,
  CatalogModelCostTierFact,
  CatalogProvenanceFact,
  CatalogProviderFact,
  DirectoryCatalogCapability,
  DirectoryCatalogValues,
} from "./catalogs.ts";
import type {
  FormsCapability,
  MessagesSnapshotCapability,
  ProvidersCapability,
  RevertCommitCapability,
  ToolHostCapability,
  UsageCapability,
} from "./hosted-capabilities.ts";
import type {
  ActivityCapability,
  CommandsCapability,
  FilesCapability,
  HistoryCapability,
  ImagesCapability,
  ModelsWarmCapability,
  ProjectsNativeCapability,
  PromptCheckSubmissionInput,
  PromptCheckSubmissionResult,
  PromptDeliveryFact,
  PromptFindSubmissionInput,
  PromptFindSubmissionResult,
  PromptWithdrawInput,
  PromptWithdrawResult,
  QuestionsCapability,
  RestoreCapability,
  RevertCapability,
  RevertCodeCapability,
  SessionQueueCapability,
  SessionsActionsCapability,
  SessionTransferCapability,
  ShellCapability,
  ShellTerminateCapability,
  SourceCapability,
} from "./capabilities.ts";
import type {
  MessageFact,
  ModelFact,
  QuestionStepFact,
  ReplyRangeFact,
  RequestFact,
  SelectionFact,
  SessionFact,
  TerminalEvidenceFact,
  WorkspaceFact,
} from "./facts.ts";
import type { SessionID } from "./ids.ts";
import type { Instance } from "./lifecycle.ts";
import type { BackgroundIndexCapability } from "./reader.ts";
import type { OpenValue } from "./values.ts";

/** Draft 9 A5. @implementedBy otk */
export interface SessionIdentitiesInput {
  ids: readonly SessionID[];
}

/** Draft 9 A5. @implementedBy adapter */
export interface SessionIdentityFact {
  id: SessionID;
  workspace?: WorkspaceFact;
  parentID?: SessionID;
}

/** Draft 9 A5. @implementedBy adapter */
export interface SessionIdentitiesResult {
  items: readonly SessionIdentityFact[];
}

/** Draft 9 A5. Unknown purposes are ordinary reads. @implementedBy otk */
export interface SessionGetInput {
  id: SessionID;
  purpose?: OpenValue<"send" | "route" | "hydrate">;
}

/** Draft 9 A5. @implementedBy adapter */
export interface SessionGetResult {
  session: SessionFact;
}

/** Draft 9 A5. @implementedBy otk */
export interface SessionsListInput {
  workspace?: WorkspaceFact;
  parentID?: SessionID;
  /** With no parentID, apply the roots-only scope before paging. */
  rootsOnly?: true;
  query?: string;
  cursor?: string;
  limit?: number;
}

/** Draft 9 A5. Unreadable is unavailable, not an empty list. @implementedBy adapter */
export interface SessionsListResult {
  items: readonly SessionFact[];
  cursor?: string;
  /** Opaque native list authority; a discontinuity changes the token. */
  sourceGeneration?: string;
}

/** Draft 9 A5. @implementedBy otk */
export interface SessionChildrenInput {
  id: SessionID;
}

/** Draft 9 A5. @implementedBy adapter */
export interface SessionChildrenResult {
  items: readonly SessionFact[];
}

/** Draft 9 A5. @implementedBy adapter */
export interface SessionReads {
  identities(
    input: SessionIdentitiesInput,
    call: Call,
  ): Promise<SessionIdentitiesResult>;
  get(input: SessionGetInput, call: Call): Promise<SessionGetResult>;
  list(input: SessionsListInput, call: Call): Promise<SessionsListResult>;
  children(
    input: SessionChildrenInput,
    call: Call,
  ): Promise<SessionChildrenResult>;
}

/** Draft 9 A5. @implementedBy otk */
export interface MessagesListInput {
  id: SessionID;
  before?: string;
  priority?: "foreground" | "background";
}

/** Draft 9 A5. @implementedBy adapter */
export interface MessagesListResult {
  items: readonly MessageFact[];
  older?: string;
  page?: MessagePageFacts;
  /** Opaque witness for the optional scalar read of this body page. */
  scalarWitness?: string;
}

/** Native evidence acquired with the bodies, including evidence outside the page. @implementedBy adapter */
export interface MessagePageFacts {
  session?: SessionFact;
  /** The effective selection of the active prompt, not necessarily a page item. */
  activePrompt?: SelectionFact & { messageID: string };
  replyRanges?: readonly ReplyRangeFact[];
  /** Native response steps in order, including responses outside the body page. */
  questionSteps?: readonly QuestionStepFact[];
}

/** Exact message key for repairing a reported transcript discontinuity. @implementedBy otk */
export interface MessagesGetInput {
  id: SessionID;
  messageID: string;
}

/** An acquired body, if the adapter can supply it. @implementedBy adapter */
export interface MessagesGetResult {
  message?: MessageFact;
}

/** Draft 9 A5. @implementedBy otk */
export interface MessagesScalarsInput {
  id: SessionID;
  witness: string;
}

/** Draft 9 A5. Native scalar evidence for an acquired body page. @implementedBy adapter */
export interface MessagesScalarsResult {
  page?: MessagePageFacts;
}

/** Draft 9 A5. @implementedBy adapter */
export interface MessageReads {
  list(input: MessagesListInput, call: Call): Promise<MessagesListResult>;
  get?(input: MessagesGetInput, call: Call): Promise<MessagesGetResult>;
  scalars?(
    input: MessagesScalarsInput,
    call: Call,
  ): Promise<MessagesScalarsResult>;
}

/** Draft 9 A6 row 1. @implementedBy otk */
export interface SessionCreateInput {
  workspace: WorkspaceFact;
  title?: string;
  parentID?: SessionID;
  model?: ModelFact;
  idempotencyKey: string;
}

/** Draft 9 A6 row 1. @implementedBy adapter */
export interface SessionCreateResult {
  session: SessionFact;
}

/** Draft 9 A6 row 1. @implementedBy otk */
export interface SessionCreateFindInput {
  idempotencyKey: string;
  workspace?: WorkspaceFact;
}

/** Draft 9 A6 row 1. @implementedBy adapter */
export interface SessionCreateFindResult {
  session?: SessionFact;
}

/** Draft 9 A6 row 1. Without create, sessions are read-only. @implementedBy adapter */
export interface SessionsCreateCapability {
  create?(input: SessionCreateInput, call: Call): Promise<SessionCreateResult>;
  /** Absent and unknown are `none`: do not automatically retry an uncertain create. */
  idempotency?: OpenValue<"native" | "witness" | "none">;
  /** When absent no witness is offered. */
  find?(
    input: SessionCreateFindInput,
    call: Call,
  ): Promise<SessionCreateFindResult>;
}

/** Draft 9 A6 row 2. @implementedBy otk */
export interface SessionsLiveInput {
  ids: readonly SessionID[];
}

/** Draft 9 A6 row 2. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface SessionsLiveResult {}

/** Existing terminal evidence for one requested session. @implementedBy adapter */
export interface SessionLiveOutcome {
  id: SessionID;
  parentID?: SessionID;
  terminal?: TerminalEvidenceFact;
}

/** Draft 9 A6 row 2. @implementedBy adapter */
export interface SessionsLiveOutcomesResult {
  items: readonly SessionLiveOutcome[];
}

/** Draft 9 A6 row 2. When absent OTK re-reads open sessions with bounded backoff. @implementedBy adapter */
export interface SessionsLiveCapability {
  /** Include host-retained references in the initial native inventory. */
  retainedInventory?: true;
  hold?(input: SessionsLiveInput, call: Call): Promise<SessionsLiveResult>;
  release?(input: SessionsLiveInput, call: Call): Promise<SessionsLiveResult>;
  outcomes?(
    input: SessionsLiveInput,
    call: Call,
  ): Promise<SessionsLiveOutcomesResult>;
}

/** Draft 9 A6 row 4. An unrecognized part cannot be silently dropped. @implementedBy otk */
export interface PromptPartInput {
  kind: OpenValue<"text" | "file" | "agent">;
  text?: string;
  source?: OpenValue<"upload" | "path" | "resource" | "history">;
  name?: string;
  mime?: string;
  dataBase64?: string;
  path?: string;
  uri?: string;
  server?: string;
  message?: string;
  part?: string;
  label?: string;
  size?: number;
  sidecarID?: string;
  range?: { start: number; end?: number };
  mention?: { start: number; end: number; text: string };
}

/** Draft 9 A6 row 4 and A11. @implementedBy otk */
export interface PromptSendInput {
  id: SessionID;
  correlation: string;
  parts: readonly PromptPartInput[];
  selection?: SelectionFact;
  /** Fields explicitly changed; absent retains the legacy selection input semantics. */
  selectionEdits?: readonly OpenValue<"model" | "agent" | "variant">[];
  /** Unknown modes are unsupported. */
  mode?: OpenValue<"normal" | "shell">;
  /** Unknown delivery modes are unsupported. */
  delivery?: OpenValue<"queue" | "steer" | "idle">;
}

/** Draft 9 A6 row 4. Unknown state does not prove admission. @implementedBy adapter */
export interface PromptReceipt {
  correlation: string;
  message?: string;
  state: OpenValue<"accepted" | "queued" | "started">;
}

/** Draft 9 A6 row 4. An unknown blocker still means no native effect. @implementedBy adapter */
export interface PromptBlocked {
  correlation: string;
  state: "blocked";
  blocker: OpenValue<"native-busy" | "selection-needs-idle">;
}

/** Draft 9 A6 row 4. @implementedBy otk */
export interface PromptAbortInput {
  id: SessionID;
}

/** Draft 9 A6 row 4. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface PromptAbortResult {}

/** Draft 9 A6 row 4. @implementedBy adapter */
export interface PromptCapability {
  /** When absent, read-only. Failure to prove the outcome is `unknown`. */
  send?(
    input: PromptSendInput,
    call: Call,
  ): Promise<PromptReceipt | PromptBlocked>;
  /** When absent, no adapter interrupt. */
  abort?(input: PromptAbortInput, call: Call): Promise<PromptAbortResult>;
  /** Draft 9 A6 row 4, A12; legacy `prompt.findSubmission`. Absent: no presence witness. */
  findSubmission?(
    input: PromptFindSubmissionInput,
    call: Call,
  ): Promise<PromptFindSubmissionResult>;
  /** Draft 9 A6 row 4, A12; legacy `prompt.checkSubmission`. Absent: uncertainty stays unsettled. */
  checkSubmission?(
    input: PromptCheckSubmissionInput,
    call: Call,
  ): Promise<PromptCheckSubmissionResult>;
  /** Draft 9 A6 row 4; legacy `prompt.withdraw`. Absent: no native withdrawal. */
  withdraw?(
    input: PromptWithdrawInput,
    call: Call,
  ): Promise<PromptWithdrawResult>;
}

/** Draft 9 A6 row 6. @implementedBy otk */
export interface PermissionsListInput {
  id: SessionID;
}

/** Draft 9 A6 row 6. @implementedBy adapter */
export interface PermissionsListResult {
  items: readonly RequestFact[];
}

/** Draft 9 A13. @implementedBy otk */
export interface PermissionReplyInput {
  requestID: string;
  /** Original request owner, when known to the caller. */
  ownerSessionID?: SessionID;
  optionId: string;
  note?: string;
  /** Confirm the native inventory no longer offers the request after replying. */
  verifySettlement?: boolean;
}

/** Draft 9 A6 row 6. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface PermissionReplyResult {}

/** Draft 9 A6 row 6. When absent no permission is asked. @implementedBy adapter */
export interface PermissionsCapability {
  list?(
    input: PermissionsListInput,
    call: Call,
  ): Promise<PermissionsListResult>;
  /** Authoritative live native permission inventory, never a retained cache. */
  current?(
    input: PermissionsListInput,
    call: Call,
  ): Promise<PermissionsListResult>;
  reply?(
    input: PermissionReplyInput,
    call: Call,
  ): Promise<PermissionReplyResult>;
}

/** Draft 9 A6 row 9. @implementedBy otk */
export interface SessionCatalogInput {
  id: SessionID;
}

/** Draft 9 A14. Unrecognized statuses have no known status. @implementedBy adapter */
export interface SessionModelFact {
  ref: ModelFact;
  name?: string;
  providerName?: string;
  status?: OpenValue<"alpha" | "beta" | "active" | "deprecated">;
  variants?: string[];
  free?: boolean;
  contextLimit?: number;
  releaseDate?: string;
  cost?: CatalogModelCostFact;
  costs?: CatalogModelCostTierFact[];
  provenance?: CatalogProvenanceFact[];
}

/** Draft 9 A14. @implementedBy adapter */
export interface SessionModelDefault {
  model: ModelFact;
  purpose?: string;
}

/** Draft 9 A6 row 9. @implementedBy adapter */
export interface SessionModelsResult {
  items: readonly SessionModelFact[];
  defaults?: readonly SessionModelDefault[];
  defaultState?: OpenValue<"configured" | "applied" | "unknown">;
  defaultVariant?: string;
  providers?: readonly CatalogProviderFact[];
  provenance?: CatalogProvenanceFact[];
}

/** Draft 9 A6 row 9. @implementedBy adapter */
export interface SessionAgentFact {
  id: string;
  name?: string;
  description?: string;
  color?: string;
  model?: ModelFact;
  primary?: boolean;
  mention?: boolean;
  variant?: string;
}

/** Draft 9 A6 row 9. @implementedBy adapter */
export interface SessionAgentsResult {
  items: readonly SessionAgentFact[];
}

/** Native resource offers for this session's directory. @implementedBy adapter */
export interface SessionResourcesResult {
  items: NonNullable<NonNullable<DirectoryCatalogValues["resources"]>["value"]>;
}

/** Draft 9 A6 row 9. An absent list is not offered. @implementedBy adapter */
export interface SessionCatalogCapability {
  models?(input: SessionCatalogInput, call: Call): Promise<SessionModelsResult>;
  agents?(input: SessionCatalogInput, call: Call): Promise<SessionAgentsResult>;
  resources?(
    input: SessionCatalogInput,
    call: Call,
  ): Promise<SessionResourcesResult>;
}

/** Draft 9 A6. Optional; detect each member separately. @implementedBy adapter */
export interface AdapterCapabilities {
  readonly "tools.host"?: ToolHostCapability;
  readonly "sessions.create"?: SessionsCreateCapability;
  readonly "sessions.live"?: SessionsLiveCapability;
  readonly prompt?: PromptCapability;
  readonly permissions?: PermissionsCapability;
  readonly "catalogs.session"?: SessionCatalogCapability;
  readonly "catalogs.directory"?: DirectoryCatalogCapability;
  /** Draft 9 A6 row 4; legacy `prompt.delivery`. Absent: OTK queue and defaults. */
  readonly "prompt.delivery"?: PromptDeliveryFact;
  readonly commands?: CommandsCapability;
  readonly files?: FilesCapability;
  readonly history?: HistoryCapability;
  readonly questions?: QuestionsCapability;
  readonly forms?: FormsCapability;
  readonly "messages.snapshot"?: MessagesSnapshotCapability;
  readonly "revert.commit"?: RevertCommitCapability;
  readonly usage?: UsageCapability;
  readonly providers?: ProvidersCapability;
  readonly "sessions.actions"?: SessionsActionsCapability;
  readonly "sessions.queue"?: SessionQueueCapability;
  readonly "sessions.transfer"?: SessionTransferCapability;
  readonly revert?: RevertCapability;
  readonly "revert.code"?: RevertCodeCapability;
  readonly restore?: RestoreCapability;
  readonly shell?: ShellCapability;
  readonly "shell.terminate"?: ShellTerminateCapability;
  readonly images?: ImagesCapability;
  readonly source?: SourceCapability;
  readonly "projects.native"?: ProjectsNativeCapability;
  readonly activity?: ActivityCapability;
  readonly "models.warm"?: ModelsWarmCapability;
  /** Draft 9 A10. When absent, index through the ordinary reads. */
  readonly "index.background"?: BackgroundIndexCapability;
}

/** Draft 9 A3 and A5: one running instance owns these reads. @implementedBy adapter */
export interface Adapter extends Instance {
  readonly sessions: SessionReads;
  readonly messages: MessageReads;
  /** When absent, only the required reads and lifecycle are supported. */
  readonly capabilities?: AdapterCapabilities;
}
