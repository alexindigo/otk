// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterCall, ReadCall } from "./errors.ts";
import type {
  AuthStatus,
  DeliveryEvidence,
  Inventory,
  McpServerFact,
  MessageFact,
  QuotaWindow,
  ReplyReceipt,
  RequestOffer,
  RequestResponse,
  SessionCapabilities,
  SessionOption,
  SessionSummary,
  TaskFact,
  TurnAbortInput,
  TurnSendInput,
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
import type { OpenString, OptionValues } from "./open.ts";

// Every pull result carries `asOf`: `AdapterSink.seq` as it was before the
// adapter began to read native state. A change during the read then has a
// higher sequence, and the reducer keeps it over the pull.

export interface SessionStoreCapability {
  list(
    query: {
      readonly workspace?: WorkspaceRef;
      readonly cursor?: string;
      readonly limit?: number;
      readonly changedSince?: number;
    } | undefined,
    call: ReadCall,
  ): Promise<{
    readonly items: readonly SessionSummary[];
    readonly nextCursor?: string;
    /** "complete" only when nothing the query asks for is missing. */
    readonly authority: "complete" | "partial" | "unknown";
    readonly asOf: number;
  }>;
  get(sessionID: SessionID, call: ReadCall): Promise<{
    readonly session: SessionSummary | null;
    readonly authority: "live" | "cached" | "unknown";
    readonly asOf: number;
  }>;
  messages(
    query: {
      readonly sessionID: SessionID;
      readonly cursor?: string;
      readonly limit?: number;
      readonly snapshotID?: string;
    },
    call: ReadCall,
  ): Promise<{
    readonly sessionID: SessionID;
    readonly snapshotID: string;
    readonly historyRevision: string;
    readonly items: readonly MessageFact[];
    readonly olderCursor?: string;
    readonly coverage: "complete" | "range" | "tail";
    readonly authority: "complete" | "partial" | "unknown";
    readonly asOf: number;
  }>;
  create?(
    input: {
      readonly workspace?: WorkspaceRef;
      readonly title?: string;
      readonly idempotencyKey?: string;
      readonly options?: OptionValues;
    },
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

export interface TurnCapability {
  send(input: TurnSendInput, call: AdapterCall): Promise<{
    readonly correlation: CorrelationID;
    readonly disposition: OpenString<
      "started" | "queued" | "steered" | "handled"
    >;
    readonly turnID?: TurnID;
    readonly messageID?: MessageID;
    readonly appliedOptions?: OptionValues;
  }>;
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

export interface RequestCapability {
  list(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<Inventory<RequestOffer>>;
  reply(
    input: {
      readonly sessionID: SessionID;
      readonly requestID: RequestID;
      readonly idempotencyKey: string;
      readonly response: RequestResponse;
    },
    call: AdapterCall,
  ): Promise<ReplyReceipt>;
}

export interface OptionCapability {
  list(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<{
    readonly options: readonly SessionOption[];
    readonly asOf: number;
  }>;
  set?(
    input: { readonly sessionID: SessionID; readonly options: OptionValues },
    call: AdapterCall,
  ): Promise<{ readonly applied: OptionValues }>;
}

export interface TaskCapability {
  list(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<Inventory<TaskFact>>;
  output?(
    taskID: TaskID,
    offset: number | undefined,
    call: ReadCall,
  ): Promise<{
    readonly text: string;
    readonly nextOffset: number;
    readonly done: boolean;
  }>;
  messages?(
    taskID: TaskID,
    cursor: string | undefined,
    call: ReadCall,
  ): Promise<{
    readonly items: readonly MessageFact[];
    readonly olderCursor?: string;
  }>;
  cancel?(
    taskID: TaskID,
    call: AdapterCall,
  ): Promise<{ readonly cancelled: boolean }>;
}

export interface SessionActionsCapability {
  rename?(
    sessionID: SessionID,
    title: string,
    call: AdapterCall,
  ): Promise<void>;
  archive?(
    sessionID: SessionID,
    archived: boolean,
    call: AdapterCall,
  ): Promise<void>;
  delete?(sessionID: SessionID, call: AdapterCall): Promise<void>;
  fork?(
    sessionID: SessionID,
    atMessageID: MessageID | undefined,
    call: AdapterCall,
  ): Promise<{ readonly session: SessionSummary }>;
  compact?(sessionID: SessionID, call: AdapterCall): Promise<void>;
}

export interface RevertCapability {
  revertHistory?(
    sessionID: SessionID,
    toMessageID: MessageID,
    call: AdapterCall,
  ): Promise<{ readonly historyRevision: string }>;
  revertFiles?(
    sessionID: SessionID,
    toMessageID: MessageID,
    call: AdapterCall,
  ): Promise<void>;
}

/** For harnesses whose history is a branching tree. */
export interface SessionTreeCapability {
  tree(sessionID: SessionID, call: ReadCall): Promise<{
    readonly activeLeafID?: MessageID;
    readonly nodes: readonly {
      readonly id: MessageID;
      readonly parentID?: MessageID;
      readonly label?: string;
    }[];
    readonly asOf: number;
  }>;
  selectLeaf?(
    sessionID: SessionID,
    leafID: MessageID,
    call: AdapterCall,
  ): Promise<{ readonly historyRevision: string }>;
}

export interface AuthCapability {
  status(call: ReadCall): Promise<AuthStatus>;
  signIn?(call: AdapterCall): Promise<{
    readonly url?: string;
    readonly code?: string;
    readonly instructions?: string;
  }>;
  signOut?(call: AdapterCall): Promise<void>;
}

export interface QuotaCapability {
  list(call: ReadCall): Promise<{
    readonly windows: readonly QuotaWindow[];
    readonly asOf: number;
  }>;
}

export interface McpCapability {
  list(
    sessionID: SessionID | undefined,
    call: ReadCall,
  ): Promise<{
    readonly servers: readonly McpServerFact[];
    readonly asOf: number;
  }>;
}
