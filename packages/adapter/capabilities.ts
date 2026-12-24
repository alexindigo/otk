// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterCall, ReadCall } from "./errors.ts";
import type {
  AuthStatus,
  FilePart,
  MessageFact,
  OpenString,
  OptionValues,
  QuotaWindow,
  RequestOffer,
  RequestResponse,
  SessionOption,
  SessionSummary,
  TaskFact,
} from "./facts.ts";
import type {
  CorrelationID,
  MessageID,
  RequestID,
  SessionID,
  TaskID,
  TurnID,
  WatchID,
  WorkspaceRef,
} from "./ids.ts";

export interface Inventory<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly authority: "complete" | "partial" | "unknown";
}

export interface SessionListQuery {
  readonly workspace?: WorkspaceRef;
  readonly cursor?: string;
  readonly limit?: number;
  readonly changedSince?: number;
}

export interface MessageQuery {
  readonly sessionID: SessionID;
  readonly cursor?: string;
  readonly limit?: number;
  readonly snapshotID?: string;
}

export interface MessagePage {
  readonly sessionID: SessionID;
  readonly snapshotID: string;
  readonly historyRevision: string;
  readonly items: readonly MessageFact[];
  readonly olderCursor?: string;
  readonly coverage: "complete" | "range" | "tail";
  readonly authority: Inventory<MessageFact>["authority"];
}

export interface SessionCreateInput {
  readonly workspace?: WorkspaceRef;
  readonly title?: string;
  readonly idempotencyKey?: string;
  readonly options?: OptionValues;
}

export interface SessionStoreCapability {
  list(
    query: SessionListQuery | undefined,
    call: ReadCall,
  ): Promise<Inventory<SessionSummary>>;
  get(sessionID: SessionID, call: ReadCall): Promise<{
    readonly session: SessionSummary | null;
    readonly authority: "live" | "cached" | "unknown";
  }>;
  messages(query: MessageQuery, call: ReadCall): Promise<MessagePage>;
  create?(
    input: SessionCreateInput,
    call: AdapterCall,
  ): Promise<{ readonly session: SessionSummary }>;
  capabilities?(
    sessionID: SessionID,
    call: ReadCall,
  ): Promise<SessionCapabilities>;
}

export interface TranscriptWatchCapability {
  watch(
    sessionID: SessionID,
    call: ReadCall,
  ): Promise<{ readonly watchID: WatchID }>;
  unwatch(
    sessionID: SessionID,
    watchID: WatchID,
    call: ReadCall,
  ): Promise<void>;
}

export interface TurnSendInput {
  readonly sessionID: SessionID;
  readonly correlation: CorrelationID;
  readonly text: string;
  readonly files?: readonly FilePart[];
  readonly options?: OptionValues;
}

export interface TurnAdmission {
  readonly correlation: CorrelationID;
  readonly disposition: OpenString<
    "started" | "queued" | "steered" | "handled"
  >;
  readonly turnID?: TurnID;
  readonly messageID?: MessageID;
  readonly appliedOptions?: OptionValues;
}

export type DeliveryEvidence =
  | { readonly state: "accepted"; readonly admission: TurnAdmission }
  | { readonly state: "not-accepted" | "unknown"; readonly reason?: string };

export interface TurnAbortInput {
  readonly sessionID: SessionID;
  readonly turnID?: TurnID;
}

export interface TurnCapability {
  send(input: TurnSendInput, call: AdapterCall): Promise<TurnAdmission>;
  lookup?(
    sessionID: SessionID,
    correlation: CorrelationID,
    call: ReadCall,
  ): Promise<DeliveryEvidence>;
  withdraw?(
    sessionID: SessionID,
    correlation: CorrelationID,
    call: AdapterCall,
  ): Promise<{
    readonly withdrawn: boolean;
    readonly reason?: string;
  }>;
  abort?(input: TurnAbortInput, call: AdapterCall): Promise<{
    readonly confirmed: boolean;
    readonly remainingQueued?: readonly string[];
  }>;
  resume?(
    sessionID: SessionID,
    call: AdapterCall,
  ): Promise<{ readonly turnID?: TurnID }>;
}

export interface OptionCapability {
  list?(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<readonly SessionOption[]>;
  set?(
    sessionID: SessionID,
    options: OptionValues,
    call: AdapterCall,
  ): Promise<readonly SessionOption[]>;
}

export interface RequestReplyInput {
  readonly sessionID: SessionID;
  readonly requestID: RequestID;
  readonly response: RequestResponse;
  readonly idempotencyKey: string;
}

export interface ReplyReceipt {
  readonly state: "settled" | "already-settled";
}

export interface RequestCapability {
  list?(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<Inventory<RequestOffer>>;
  reply?(input: RequestReplyInput, call: AdapterCall): Promise<ReplyReceipt>;
}

export interface TaskCapability {
  list?(sessionID: SessionID, call: ReadCall): Promise<Inventory<TaskFact>>;
  cancel?(
    sessionID: SessionID,
    taskID: TaskID,
    call: AdapterCall,
  ): Promise<{ readonly confirmed: boolean }>;
}

export interface SessionActionsCapability {
  rename?(
    sessionID: SessionID,
    title: string,
    call: AdapterCall,
  ): Promise<SessionSummary>;
  archive?(
    sessionID: SessionID,
    archived: boolean,
    call: AdapterCall,
  ): Promise<SessionSummary>;
  remove?(sessionID: SessionID, call: AdapterCall): Promise<void>;
  fork?(
    sessionID: SessionID,
    messageID: MessageID | undefined,
    call: AdapterCall,
  ): Promise<SessionSummary>;
}

export interface RevertCapability {
  history?(
    sessionID: SessionID,
    messageID: MessageID,
    call: AdapterCall,
  ): Promise<{ readonly historyRevision: string }>;
  files?(
    sessionID: SessionID,
    messageID: MessageID,
    call: AdapterCall,
  ): Promise<void>;
}

export interface AuthCapability {
  status?(call: ReadCall): Promise<AuthStatus>;
  login?(call: AdapterCall): Promise<AuthStatus>;
  logout?(call: AdapterCall): Promise<AuthStatus>;
}

export interface QuotaCapability {
  list?(call: ReadCall): Promise<readonly QuotaWindow[]>;
}

export interface McpServerFact {
  readonly id: string;
  readonly state: OpenString<"connected" | "disconnected" | "unavailable">;
  readonly reason?: string;
}

export interface McpCapability {
  list?(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<Inventory<McpServerFact>>;
  connect?(serverID: string, call: AdapterCall): Promise<McpServerFact>;
  disconnect?(serverID: string, call: AdapterCall): Promise<McpServerFact>;
}

type MethodFlags<Capability> = {
  readonly [Method in keyof Capability]?: boolean;
};

export interface SessionCapabilities {
  readonly sessions?: MethodFlags<SessionStoreCapability>;
  readonly transcripts?: MethodFlags<TranscriptWatchCapability>;
  readonly turns?: MethodFlags<TurnCapability>;
  readonly options?: MethodFlags<OptionCapability>;
  readonly requests?: MethodFlags<RequestCapability>;
  readonly tasks?: MethodFlags<TaskCapability>;
  readonly sessionActions?: MethodFlags<SessionActionsCapability>;
  readonly revert?: MethodFlags<RevertCapability>;
  readonly auth?: MethodFlags<AuthCapability>;
  readonly quota?: MethodFlags<QuotaCapability>;
  readonly mcp?: MethodFlags<McpCapability>;
}
