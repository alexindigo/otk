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

export type PromptPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "file"; readonly path: string; readonly mime?: string }
  | {
    readonly kind: "image";
    readonly mime: string;
    readonly dataBase64?: string;
    readonly path?: string;
  };

export type DeliveryMode = OpenString<"send" | "queue" | "steer" | "inject">;

/** An adapter refuses a part kind or delivery mode it cannot honour, before any effect. */
export interface TurnSendInput {
  readonly sessionID: SessionID;
  readonly correlation: CorrelationID;
  readonly parts: readonly PromptPart[];
  readonly delivery?: DeliveryMode;
  readonly options?: OptionValues;
}

export interface TurnAbortInput {
  readonly sessionID: SessionID;
  readonly turnID?: TurnID;
  /** Also drop queued prompts; the result then lists any that remain. */
  readonly clearQueued?: boolean;
}

export interface DeliveryEvidence {
  /**
   * `lost`: the harness does not hold the input and will not run it, so it may
   * be sent again. `failed`: its turn ended without completing. `unknown` with
   * IDs: the input was admitted, but how it ended cannot be told.
   */
  readonly status:
    | "unknown"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "withdrawn"
    | "lost";
  readonly turnID?: TurnID;
  readonly messageID?: MessageID;
}

export type RequestLifetime = "callback" | "message" | "durable";

export interface RequestChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly scope?: OpenString<"once" | "session" | "always">;
}

export interface RequestField {
  readonly id: string;
  readonly label: string;
  readonly kind: OpenString<
    "text" | "secret" | "boolean" | "select" | "multiselect"
  >;
  readonly required?: boolean;
  readonly defaultValue?: unknown;
  readonly choices?: readonly RequestChoice[];
}

export type RequestOffer =
  & {
    readonly id: RequestID;
    readonly sessionID: SessionID;
    readonly turnID?: TurnID;
    /** Runtime incarnation that holds the callback of a `callback` request. */
    readonly runtimeID?: string;
    readonly lifetime: RequestLifetime;
    readonly automation: "allowed" | "human-only";
    readonly createdAt?: number;
    readonly expiresAt?: number;
    readonly title: string;
    readonly description?: string;
  }
  & (
    | {
      readonly kind: "approval";
      readonly action: string;
      readonly detail?: unknown;
      readonly choices: readonly RequestChoice[];
    }
    | { readonly kind: "question"; readonly fields: readonly RequestField[] }
    | { readonly kind: "form"; readonly fields: readonly RequestField[] }
    | {
      readonly kind: "unknown";
      readonly nativeKind: string;
      readonly payload?: unknown;
    }
  );

export type RequestResponse =
  | {
    readonly kind: "approval";
    readonly choiceID: string;
    readonly note?: string;
  }
  | {
    readonly kind: "question";
    readonly answers: Readonly<Record<string, unknown>>;
  }
  | {
    readonly kind: "form";
    readonly values: Readonly<Record<string, unknown>>;
  }
  | { readonly kind: "dismiss"; readonly reason?: string };

export interface ReplyReceipt {
  readonly status: "accepted" | "already-resolved" | "expired" | "rejected";
  readonly reason?: string;
}

export interface Inventory<T> {
  readonly items: readonly T[];
  /** Only a "complete" inventory says that what it leaves out is gone. */
  readonly authority: "complete" | "partial" | "unknown";
  /** `AdapterSink.seq` before the adapter began to read native state. */
  readonly asOf: number;
}

export interface TaskFact {
  readonly id: TaskID;
  readonly sessionID: SessionID;
  readonly turnID?: TurnID;
  /** Runtime incarnation that runs a `runtime` task. */
  readonly runtimeID?: string;
  readonly lifetime: "turn" | "runtime" | "durable";
  readonly title: string;
  readonly status: OpenString<
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted"
  >;
  readonly childSessionID?: SessionID;
  readonly startedAt?: number;
  readonly updatedAt?: number;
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

/** What a harness really does; an absent flag means it does not. */
export interface SessionCapabilities {
  readonly watchTranscript?: boolean;
  readonly send?: boolean;
  /** Modes `TurnSendInput.delivery` accepts; every other mode is refused. */
  readonly deliveryModes?: readonly DeliveryMode[];
  readonly abort?: boolean;
  readonly resume?: boolean;
  readonly createSession?: boolean;
  readonly archive?: boolean;
  readonly delete?: boolean;
  readonly rename?: boolean;
  readonly fork?: boolean;
  readonly compact?: boolean;
  readonly revertHistory?: boolean;
  readonly revertFiles?: boolean;
  readonly tree?: boolean;
  readonly requests?: boolean;
  readonly tasks?: boolean;
  readonly options?: boolean;
  readonly auth?: boolean;
  readonly quota?: boolean;
  readonly mcp?: boolean;
}
