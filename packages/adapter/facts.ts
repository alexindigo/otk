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
import type { OpenString, OptionValues } from "./open.ts";

export type RelationKind = OpenString<
  "child" | "fork" | "attached" | "worker" | "branch"
>;

export interface SessionRelation {
  readonly kind: RelationKind;
  readonly sessionID: SessionID;
  readonly label?: string;
}

export interface SessionActivity {
  readonly authority: "live" | "cached" | "unknown";
  readonly activeTurnIDs: readonly TurnID[];
  readonly work: "active" | "none" | "unknown";
  readonly pendingContinuation?: boolean | "unknown";
}

export interface SessionSummary {
  readonly id: SessionID;
  readonly workspace?: WorkspaceRef;
  readonly title?: string;
  readonly relations?: readonly SessionRelation[];
  readonly archived?: boolean;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly activity: SessionActivity;
  readonly activeOptions?: OptionValues;
}

export type TurnTrigger = OpenString<
  "prompt" | "steer" | "autonomous" | "resume"
>;

export interface TurnFact {
  readonly id: TurnID;
  readonly trigger?: TurnTrigger;
  /** Zero, one, or many client input correlations consumed by this turn. */
  readonly consumedInputs?: readonly CorrelationID[];
  readonly startedAt?: number;
  readonly appliedOptions?: OptionValues;
}

export type MessageRole = OpenString<
  "user" | "assistant" | "system" | "agent" | "external"
>;

export interface MessageFact {
  readonly id: MessageID;
  /** Adapter-supplied total order within the session's current historyRevision. */
  readonly order: number | string;
  readonly role: MessageRole;
  readonly turnID?: TurnID;
  readonly createdAt?: number;
  readonly executedOptions?: OptionValues;
  readonly parts: readonly PartFact[];
}

export type PartFact =
  | { readonly kind: "text"; readonly id: PartID; readonly text: string }
  | { readonly kind: "reasoning"; readonly id: PartID; readonly text: string }
  | {
    readonly kind: "file";
    readonly id: PartID;
    readonly path?: string;
    readonly name?: string;
    readonly mime?: string;
    readonly size?: number;
    readonly uri?: string;
  }
  | {
    readonly kind: "tool";
    readonly id: PartID;
    readonly name: string;
    readonly callID?: string;
    readonly parentPartID?: PartID;
    readonly status: OpenString<
      "pending" | "running" | "completed" | "failed" | "cancelled"
    >;
    readonly input?: unknown;
    readonly output?: string;
    readonly error?: string;
  }
  | {
    readonly kind: "plan";
    readonly id: PartID;
    readonly steps: readonly {
      readonly id?: string;
      readonly title: string;
      readonly status: string;
    }[];
  }
  | {
    readonly kind: "compaction";
    readonly id: PartID;
    readonly summary?: string;
  }
  | {
    readonly kind: "unknown";
    readonly id: PartID;
    readonly nativeKind: string;
    readonly summary?: string;
    readonly payload?: unknown;
  };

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
  readonly status: OpenString<
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted"
  >;
  readonly lifetime:
    | { readonly kind: "runtime"; readonly runtimeID: string }
    | { readonly kind: "durable" }
    | { readonly kind: "turn"; readonly turnID: TurnID };
}

export interface SessionOption {
  /** e.g. "model", "agent", "variant", "effort", or a harness-specific key. */
  readonly key: string;
  readonly label: string;
  readonly kind: OpenString<"select" | "boolean" | "text">;
  readonly value?: string | boolean;
  readonly choices?: readonly {
    readonly id: string;
    readonly label: string;
    readonly group?: string;
    readonly variants?: readonly string[];
    readonly meta?: Readonly<Record<string, unknown>>;
  }[];
}

export type UsageScope = OpenString<"turn" | "session" | "window">;

export interface UsageFact {
  readonly scope: UsageScope;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cost?: { readonly amount: number; readonly currency: string };
}

export interface AuthStatus {
  readonly state: "authenticated" | "unauthenticated" | "expired" | "unknown";
  readonly account?: string;
  readonly method?: string;
  readonly reason?: string;
}

export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly used?: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly resetsAt?: number;
}

export interface McpServerFact {
  readonly name: string;
  readonly status: OpenString<
    "connected" | "disconnected" | "error" | "unknown"
  >;
  readonly reason?: string;
}
