// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CorrelationID,
  MessageID,
  PartID,
  RequestID,
  SessionID,
  TaskID,
  TurnID,
  WorkspaceRef,
} from "./ids.ts";

declare const openString: unique symbol;
export type OpenString<Known extends string> =
  | Known
  | (string & { readonly [openString]?: never });
export type OptionValues = Readonly<Record<string, string | boolean>>;

export interface SessionSummary {
  readonly id: SessionID;
  readonly workspace?: WorkspaceRef;
  readonly title?: string;
  readonly relations?: readonly {
    readonly kind: OpenString<"child" | "fork" | "attached" | "worker">;
    readonly sessionID: SessionID;
  }[];
  readonly archived?: boolean;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly activity: {
    readonly authority: "live" | "cached" | "unknown";
    readonly activeTurnIDs: readonly TurnID[];
    readonly work: "active" | "none" | "unknown";
    readonly pendingContinuation?: boolean | "unknown";
  };
}

interface PartBase {
  readonly id: PartID;
}
export interface TextPart extends PartBase {
  readonly kind: "text" | "reasoning";
  readonly text: string;
}
export interface FilePart extends PartBase {
  readonly kind: "file";
  readonly uri: string;
  readonly name?: string;
  readonly mimeType?: string;
}
export interface ToolPart extends PartBase {
  readonly kind: "tool";
  readonly name: string;
  readonly parentPartID?: PartID;
  readonly status: "pending" | "running" | "completed" | "error" | "cancelled";
  readonly input?: unknown;
  readonly output?: string;
  readonly exitCode?: number;
}
export interface PlanPart extends PartBase {
  readonly kind: "plan";
  readonly steps: readonly { readonly text: string; readonly status: string }[];
}
export interface CompactionPart extends PartBase {
  readonly kind: "compaction";
  readonly summary?: string;
}
export interface UnknownPart extends PartBase {
  readonly kind: "unknown";
  readonly nativeKind: string;
  readonly detail?: unknown;
}
export type PartFact =
  | TextPart
  | FilePart
  | ToolPart
  | PlanPart
  | CompactionPart
  | UnknownPart;

export interface MessageFact {
  readonly id: MessageID;
  readonly order: number | string;
  readonly role: OpenString<
    "user" | "assistant" | "system" | "agent" | "external"
  >;
  readonly turnID?: TurnID;
  readonly createdAt?: number;
  readonly executedOptions?: OptionValues;
  readonly parts: readonly PartFact[];
}

export interface TurnFact {
  readonly id: TurnID;
  readonly correlation?: CorrelationID;
  readonly messageID?: MessageID;
  readonly startedAt?: number;
}

export interface UsageFact {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
}

export type RequestLifetime =
  | { readonly kind: "callback"; readonly runtimeID: string }
  | { readonly kind: "durable" }
  | { readonly kind: "message"; readonly messageID: MessageID };

export type RequestResponse =
  | { readonly kind: "choice"; readonly choice: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "dismiss" };

export interface RequestOffer {
  readonly id: RequestID;
  readonly sessionID: SessionID;
  readonly kind: OpenString<"permission" | "question" | "unknown">;
  readonly nativeKind?: string;
  readonly title?: string;
  readonly detail?: unknown;
  readonly choices?: readonly { readonly id: string; readonly title: string }[];
  readonly automation: "allowed" | "human-only";
  readonly lifetime: RequestLifetime;
  readonly turnID?: TurnID;
  readonly expiresAt?: number;
}

export interface TaskFact {
  readonly id: TaskID;
  readonly sessionID: SessionID;
  readonly turnID?: TurnID;
  readonly title?: string;
  readonly status:
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  readonly lifetime:
    | { readonly kind: "runtime"; readonly runtimeID: string }
    | { readonly kind: "durable" }
    | { readonly kind: "turn"; readonly turnID: TurnID };
}

export interface SessionOption {
  readonly id: string;
  readonly title?: string;
  readonly value: string | boolean;
  readonly choices?: readonly {
    readonly value: string | boolean;
    readonly title: string;
  }[];
}

export interface AuthStatus {
  readonly state: OpenString<"authenticated" | "login-required" | "unknown">;
  readonly reason?: string;
}

export interface QuotaWindow {
  readonly id: string;
  readonly used?: number;
  readonly limit?: number;
  readonly resetsAt?: number;
}
