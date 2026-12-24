// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterErrorInit } from "./errors.ts";
import type {
  AuthStatus,
  MessageFact,
  PartFact,
  QuotaWindow,
  RequestOffer,
  SessionCapabilities,
  SessionOption,
  SessionSummary,
  TaskFact,
  TurnFact,
  UsageFact,
} from "./facts.ts";
import type { HookManifest } from "./hooks.ts";
import type {
  CorrelationID,
  MessageID,
  PartID,
  RequestID,
  SessionID,
  TaskID,
  TurnID,
  WatchID,
} from "./ids.ts";
import type { OpenString } from "./open.ts";

export type AdapterEvent =
  | {
    readonly type: "status";
    readonly state: "connected" | "reconnecting" | "unavailable";
    readonly reason?: string;
  }
  | {
    readonly type: "capabilities.updated";
    readonly sessionID?: SessionID;
    readonly capabilities: SessionCapabilities;
  }
  | {
    readonly type: "runtime.restarted";
    readonly scope: "instance" | { readonly sessionID: SessionID };
    readonly previousRuntimeID?: string;
    readonly runtimeID: string;
  }
  | { readonly type: "session.upsert"; readonly session: SessionSummary }
  | { readonly type: "session.remove"; readonly sessionID: SessionID }
  | {
    readonly type: "transcript.reset";
    readonly sessionID: SessionID;
    readonly watchID: WatchID;
    readonly messages: readonly MessageFact[];
    readonly coverage: "complete" | "tail";
    readonly olderCursor?: string;
    readonly consistency: "cut" | "reconcile";
    readonly historyRevision: string;
  }
  | {
    readonly type: "transcript.invalid";
    readonly sessionID: SessionID;
    readonly reason: OpenString<"compaction" | "revert" | "branch" | "gap">;
    readonly historyRevision: string;
  }
  | {
    readonly type: "turn.started";
    readonly sessionID: SessionID;
    readonly turn: TurnFact;
  }
  | {
    readonly type: "turn.ended";
    readonly sessionID: SessionID;
    readonly turnID: TurnID;
    readonly outcome: OpenString<
      "completed" | "interrupted" | "failed" | "refused"
    >;
    readonly resumable: boolean;
    readonly consumedInputs?: readonly CorrelationID[];
    readonly usage?: UsageFact;
    readonly failure?: AdapterErrorInit;
  }
  | {
    readonly type: "message.upsert";
    readonly sessionID: SessionID;
    readonly mode: "full" | "metadata";
    readonly message: MessageFact;
  }
  | {
    readonly type: "message.remove";
    readonly sessionID: SessionID;
    readonly messageID: MessageID;
  }
  | {
    readonly type: "part.upsert";
    readonly sessionID: SessionID;
    readonly messageID: MessageID;
    readonly revision: number;
    readonly part: PartFact;
  }
  | {
    readonly type: "part.delta";
    readonly sessionID: SessionID;
    readonly messageID: MessageID;
    readonly partID: PartID;
    readonly field: "text" | "reasoning" | "tool.output";
    readonly baseRevision: number;
    readonly revision: number;
    readonly offset: number;
    readonly text: string;
  }
  | {
    readonly type: "part.final";
    readonly sessionID: SessionID;
    readonly messageID: MessageID;
    readonly partID: PartID;
    readonly revision: number;
    readonly part: PartFact;
  }
  | { readonly type: "request.upsert"; readonly request: RequestOffer }
  | {
    readonly type: "request.resolved";
    readonly sessionID: SessionID;
    readonly requestID: RequestID;
    readonly by: OpenString<
      "reply" | "native" | "cancelled" | "expired" | "lost"
    >;
    readonly reason?: string;
  }
  | { readonly type: "task.upsert"; readonly task: TaskFact }
  | {
    readonly type: "task.ended";
    readonly sessionID: SessionID;
    readonly taskID: TaskID;
    readonly status: OpenString<
      "completed" | "failed" | "cancelled" | "interrupted"
    >;
  }
  | {
    readonly type: "options.updated";
    readonly sessionID?: SessionID;
    readonly options: readonly SessionOption[];
  }
  | { readonly type: "auth.updated"; readonly status: AuthStatus }
  | {
    readonly type: "quota.updated";
    readonly windows: readonly QuotaWindow[];
  }
  | { readonly type: "hooks.updated"; readonly manifest: HookManifest };

export interface EmitReceipt {
  /** Sequence OTK assigned to the event, or -1 when the start is revoked. */
  readonly seq: number;
  /**
   * Present when too many events wait to be consumed: await it before reading
   * more from the harness. The event itself was accepted. It never rejects, and
   * it also settles when the start stops or is revoked.
   */
  readonly ready?: Promise<void>;
}

export interface AdapterSink {
  /** Token of the start this sink is bound to. */
  readonly startToken: string;
  /** Latest sequence of this start (0 before its first emit); stamps `asOf`. */
  readonly seq: number;
  /** Queues the event for OTK; an accepted event is never dropped. */
  emit(event: AdapterEvent): EmitReceipt;
}

export interface EventEnvelope {
  readonly startToken: string;
  readonly seq: number;
  readonly runtimeID?: string;
  readonly event: AdapterEvent;
}
