// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { TerminalLaunchResult } from "./environment.ts";
import type {
  FormFieldFact,
  MessageFact,
  RequestFact,
  TokenFact,
  WorkspaceFact,
} from "./facts.ts";
import type { SessionID } from "./ids.ts";
import type {
  MessagePageFacts,
  SessionAgentsResult,
  SessionGetResult,
  SessionModelsResult,
} from "./adapter.ts";
import type { OpenValue } from "./values.ts";

/** Draft 9 A6 row 3. @implementedBy otk */
export interface MessagesSnapshotInput {
  id: SessionID;
  before?: string;
  scope?: { messageIDs: readonly string[]; bodyOnly?: true };
}

/** Draft 9 A6 row 3. @implementedBy adapter */
export interface MessagesSnapshotResult {
  items: readonly MessageFact[];
  older?: string;
  page?: MessagePageFacts;
}

/** Draft 9 A6 row 3. @implementedBy otk */
export interface MessagesSnapshotMetadataInput {
  id: SessionID;
}

/** Draft 9 A6 row 3; legacy `snapshotMessages`. Does not publish or change live state. @implementedBy adapter */
export interface MessagesSnapshotCapability {
  snapshot?(
    input: MessagesSnapshotInput,
    call: Call,
  ): Promise<MessagesSnapshotResult>;
  /** Session metadata at the snapshot baseline; do not acquire message or revert bodies. */
  metadata?(
    input: MessagesSnapshotMetadataInput,
    call: Call,
  ): Promise<SessionGetResult>;
}

export type FormAnswerFact = Record<
  string,
  string | number | boolean | string[]
>;

/** Draft 9 A6 row 6. @implementedBy adapter */
export interface FormsListInput {
  id?: SessionID;
  workspace?: WorkspaceFact;
}
/** Draft 9 A6 row 6. @implementedBy adapter */
export interface FormsListResult {
  items: readonly RequestFact[];
}
/** Draft 9 A6 row 6. @implementedBy adapter */
export interface FormReplyInput {
  requestID: string;
  answer: FormAnswerFact;
}
/** Draft 9 A6 row 6. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface FormReplyResult {}
/** Draft 9 A6 row 6. @implementedBy adapter */
export interface FormCancelInput {
  requestID: string;
  message?: string;
}
/** Draft 9 A6 row 6. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface FormCancelResult {}
/** Draft 9 A6 row 6; legacy `forms.list`, `forms.reply`, `forms.cancel`. @implementedBy adapter */
export interface FormsCapability {
  list?(input: FormsListInput, call: Call): Promise<FormsListResult>;
  reply?(input: FormReplyInput, call: Call): Promise<FormReplyResult>;
  cancel?(input: FormCancelInput, call: Call): Promise<FormCancelResult>;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertCommitLatestInput {
  id: SessionID;
}
/** Draft 9 A6 row 8. @implementedBy adapter */
export interface RevertCommitLatestResult {
  commit?: { boundaryID: string; at: number };
}
/** Draft 9 A6 row 8; legacy `revertCommit.latest`. Read local evidence without I/O. @implementedBy adapter */
export interface RevertCommitCapability {
  latest?(input: RevertCommitLatestInput, call: Call): RevertCommitLatestResult;
}

/** Draft 9 A6 row 8. @implementedBy adapter */
export interface UsageReadInput {
  id: SessionID;
  turnID: string;
}
/** Draft 9 A6 row 8. @implementedBy adapter */
export interface UsageCallFact {
  id: string;
  sourceOrder?: number;
  model: { provider?: string; model: string };
  tokens: TokenFact;
  cost?: number;
  completed: boolean;
  time?: { start: number; end?: number };
  timing?: UsageTimingFact;
  tools?: { id: string; name: string; summary?: string }[];
}
/** Draft 9 A6 row 8. Unknown timing states carry no known duration. @implementedBy adapter */
export interface UsageTimingFact {
  state: OpenValue<"known" | "active" | "unknown">;
  start: number;
  end?: number;
  workingMs?: number;
  terminal?: boolean;
  reason?: OpenValue<"migration" | "missing-end" | "incomplete-evidence">;
  explanation?: string;
}
/** Draft 9 A6 row 8. @implementedBy adapter */
export interface UsageReadResult {
  calls: UsageCallFact[];
  aggregation?: OpenValue<"reported">;
  /** Turn-wide evidence; per-call durations cannot establish overlapping work. */
  timing?: UsageTimingFact;
}
/** Draft 9 A6 row 8; legacy `usage.getUsage`. @implementedBy adapter */
export interface UsageCapability {
  get?(input: UsageReadInput, call: Call): Promise<UsageReadResult>;
}

/** Non-secret display metadata. @implementedBy adapter */
export interface ProviderAccountIdentity {
  email?: string;
  plan?: string;
  org?: string;
}

/** Secret-free subscription facts, never credentials or native HTTP bodies. @implementedBy adapter */
export interface ProviderQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: number;
  detail?: string;
}
/** Normalized monetary quota facts. @implementedBy adapter */
export interface ProviderQuotaBudget {
  id: string;
  label: string;
  spent: number;
  limit: number;
  currency?: string;
  resetsAt?: number;
  scope?: string;
}
/** One independently observed quota source. @implementedBy adapter */
export interface ProviderQuotaEntry {
  providerID: string;
  label: string;
  state: "ready" | "unavailable" | "stale" | "expired" | "unsupported";
  observedAt?: number;
  plan?: string;
  account?: ProviderAccountIdentity;
  windows: readonly ProviderQuotaWindow[];
  budgets?: readonly ProviderQuotaBudget[];
  detail?: string;
}
/** Demand-owned quota observation. @implementedBy adapter */
export interface ProviderQuotaSnapshot {
  observedAt: number;
  entries: readonly ProviderQuotaEntry[];
}
/** Quotas use instance context, never caller-supplied credential inputs. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- The instance owns all quota selectors.
export interface ProviderUsageInput {}

/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderSourceFact {
  description: string;
  state: OpenValue<
    "checking" | "signed-in" | "signed-out" | "sign-in-needed" | "unavailable"
  >;
  lastGood?: OpenValue<"signed-in" | "signed-out">;
  toolID?: string;
  reason?: string;
  signIn?: boolean;
  signOut?: boolean;
  account?: ProviderAccountIdentity;
}

/** Draft 9 A6 row 10. An unknown kind requires a newer host. @implementedBy adapter */
export interface ProviderMethodFact {
  kind: OpenValue<"key" | "oauth" | "external" | "command">;
  id?: string;
  label: string;
  fields?: FormFieldFact[];
  command?: string[];
  source?: ProviderSourceFact;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderConnectionFact {
  kind: OpenValue<"credential" | "environment">;
  id?: string;
  label: string;
  method?: string;
  recordedMethod?: string;
  needsAuth: boolean;
  account?: ProviderAccountIdentity;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderIntegrationFact {
  id: string;
  name: string;
  mcp?: boolean;
  mcpNeedsAuth?: boolean;
  methods: ProviderMethodFact[];
  connections: ProviderConnectionFact[];
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProvidersListInput {
  workspace?: WorkspaceFact;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProvidersListResult {
  items: ProviderIntegrationFact[];
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderModelsInput {
  workspace?: WorkspaceFact;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderModelsResult {
  agents: SessionAgentsResult;
  models: SessionModelsResult;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderStartInput {
  workspace?: WorkspaceFact;
  integrationID: string;
  kind: OpenValue<"key" | "oauth" | "external" | "command">;
  key?: string;
  methodID?: string;
  answer?: FormAnswerFact;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderStartResult {
  attemptID?: string;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderAttemptInput {
  attemptID: string;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderAttemptResult {
  state: OpenValue<"pending" | "complete" | "failed" | "expired">;
  info?: {
    kind: OpenValue<"oauth" | "command">;
    expires: number;
    url?: string;
    instructions?: string;
    deviceCode?: string;
    mode?: OpenValue<"auto" | "code">;
    paste?: true;
  };
}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderCompleteInput {
  attemptID: string;
  code: string;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ProviderCompleteResult {}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderCancelInput {
  attemptID: string;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ProviderCancelResult {}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderAccountInput {
  workspace?: WorkspaceFact;
  integrationID: string;
  connectionID: string;
  kind: OpenValue<"rename" | "activate" | "remove">;
  label?: string;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ProviderAccountResult {}
/** Draft 9 A6 row 10. @implementedBy adapter */
export interface ProviderRefreshInput {
  workspace?: WorkspaceFact;
}
/** Draft 9 A6 row 10. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ProviderRefreshResult {}
/** Draft 9 A6 row 10 and B2. @implementedBy adapter */
export interface ProviderSignInInput {
  workspace?: WorkspaceFact;
  integrationID: string;
  methodID: string;
  answer?: FormAnswerFact;
}
/** Draft 9 A6 row 10 and B2. @implementedBy adapter */
export interface ProviderSignInResult {
  terminal?: TerminalLaunchResult;
}
/** Draft 9 A6 row 10; legacy `providers`, including `readAgentModels`. @implementedBy adapter */
export interface ProvidersCapability {
  usage?(
    input: ProviderUsageInput,
    call: Call,
  ): Promise<ProviderQuotaSnapshot>;
  list?(input: ProvidersListInput, call: Call): Promise<ProvidersListResult>;
  models?(
    input: ProviderModelsInput,
    call: Call,
  ): Promise<ProviderModelsResult>;
  start?(input: ProviderStartInput, call: Call): Promise<ProviderStartResult>;
  attempt?(
    input: ProviderAttemptInput,
    call: Call,
  ): Promise<ProviderAttemptResult>;
  complete?(
    input: ProviderCompleteInput,
    call: Call,
  ): Promise<ProviderCompleteResult>;
  cancel?(
    input: ProviderCancelInput,
    call: Call,
  ): Promise<ProviderCancelResult>;
  account?(
    input: ProviderAccountInput,
    call: Call,
  ): Promise<ProviderAccountResult>;
  refresh?(
    input: ProviderRefreshInput,
    call: Call,
  ): Promise<ProviderRefreshResult>;
  signIn?(
    input: ProviderSignInInput,
    call: Call,
  ): Promise<ProviderSignInResult>;
}
/** Tools advertised by an application-owned server. @implementedBy otk */
export interface ToolHostDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnlyHint?: boolean;
}
/** Native session attribution for one call. @implementedBy adapter */
export interface ToolHostCallContext {
  readonly sessionID?: import("./ids.ts").SessionID;
  readonly directory: string;
}
/** Application-authored tool output. @implementedBy otk */
export interface ToolHostCallResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
}
/** One directory-scoped application server. @implementedBy otk */
export interface ToolHostAttachmentInput {
  readonly directory: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly instructions?: string;
  readonly tools: readonly ToolHostDefinition[];
  call(
    name: string,
    args: Record<string, unknown>,
    context: ToolHostCallContext,
    signal: AbortSignal,
  ): Promise<ToolHostCallResult>;
}
/** Lifetime of an attached application server. @implementedBy adapter */
export interface ToolHostHandle {
  update(next: Pick<ToolHostAttachmentInput, "instructions" | "tools">): void;
  close(): void;
}
/** Optional support for application-owned agent tools. @implementedBy adapter */
export interface ToolHostCapability {
  attach(input: ToolHostAttachmentInput): ToolHostHandle;
}
