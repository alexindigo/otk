// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DigestDelta,
  SessionMetadata,
  TurnUsageSnapshot,
} from "@otk/protocol";
import type {
  LatestPrompt,
  QuestionTurnBoundary,
  ReplyBoundary,
} from "@otk/protocol";
import type { DeliveryWitness, ProviderReadPort } from "./provider-reads.ts";
import type { QuestionStep } from "./question-turns.ts";
/** Inclusive oldest message under the source's collection creation clock. */
export interface DigestBoundary {
  messageID: string;
  created: number;
}
export interface TranscriptMetadata {
  prompt?: LatestPrompt;
  boundaries: ReplyBoundary[];
  questionTurns?: readonly QuestionTurnBoundary[];
  questionSteps?: readonly QuestionStep[];
  cutoffCreated?: number;
}
export interface DigestPolicy {
  idlems: number;
  parallel: number;
  background: boolean;
  batch: number;
  slicems: number;
  cpu: number;
  memoryreserve: number;
  maxpending: number;
  publishrows: number;
  retryms: number;
  busyms: number;
}
/** The configured batch remains the owner; at most eight time-budget subdivisions
 * retain amortized native reads instead of degenerating into one query per row. */
export function digestRowFloor(policy: Pick<DigestPolicy, "batch">): number {
  return Math.max(1, Math.ceil(policy.batch / 8));
}
export interface DirtySession {
  sessionID: string;
  /** Scalar routing seed for an observed identity outside the demand window. */
  metadata?: SessionMetadata;
  revision: number;
  reason:
    | "metadata"
    | "messages"
    | "presence"
    | "attention"
    | "helper"
    | "helper-hint"
    | "delivery";
  messages?: string[];
  /** Native acquisition hints for this parent, never evidence. */
  delivery?: { witnesses?: DeliveryWitness[]; refresh?: boolean };
}
export interface DigestScope {
  directory?: string;
  sessions: string[];
  pendingPage?: boolean;
}
export interface DigestPort extends ProviderReadPort {
  /** Aggregate native permission shared with serving-isolate finite reads. */
  admission?(
    signal: AbortSignal,
    lane: import("./read-admission.ts").NativeReadLane,
  ): Promise<() => void>;
  /** Optional publication budget for a consumer's live metadata reconciliation. */
  readonly publishrows?: number;
  start(): Promise<void>;
  hydrate?(
    ids: readonly string[],
    signal: AbortSignal,
    retained?: boolean,
    options?: { turns?: boolean },
  ): Promise<void>;
  loadTurns?(id: string, signal: AbortSignal): Promise<void>;
  projects?(
    connection: number,
    signal: AbortSignal,
    publish?: (
      projects: readonly import("./types.ts").ProjectSeed[],
    ) => void | Promise<void>,
    directory?: string,
  ): Promise<
    { projects: import("./types.ts").ProjectSeed[]; hints?: string[] }
  >;
  catalog(
    connection: number,
    signal: AbortSignal,
  ): Promise<
    { entries: SessionMetadata[]; authoritative: boolean; hints?: string[] }
  >;
  observe(connection: number, dirty: readonly DirtySession[]): void;
  deleted(
    connection: number,
    sessionID: string,
    revision: number,
    metadata?: SessionMetadata,
  ): Promise<void>;
  detail(
    sessionID: string,
    turnID: string,
    signal: AbortSignal,
  ): Promise<TurnUsageSnapshot>;
  transcriptMetadata(
    sessionID: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff?: string,
    boundary?: DigestBoundary,
    foreground?: boolean,
  ): Promise<TranscriptMetadata>;
  /** Submit rebuildable work; a read never owns or joins its completion. */
  requestTranscriptCoverage?(
    sessionID: string,
    priority: "attention" | "background",
    boundary?: DigestBoundary,
  ): void;
  deleteIntent(
    sessionID: string,
    intent: string,
    phase: "begin" | "confirmed" | "failed",
    connection: number,
  ): Promise<void>;
  scope(owner: string, value: DigestScope): void;
  release(owner: string): void;
  stop(): Promise<void>;
}
export type DigestPriority =
  | "interactive"
  | "attention"
  | "visible"
  | "background";
export interface DigestIdentity {
  backfill?: "high";
  projection?: "helper";
  interruptible?: boolean;
  provider: string;
  sessionID: string;
  updated: number;
  directory?: string;
}
export interface DigestJob extends DigestIdentity {
  boundary?: DigestBoundary;
  cursor?: string;
  revision: number;
  /** Undefined keys means full reconciliation, never no work. */
  messages?: string[];
}
export interface DigestBudget {
  rows: number;
  until: number;
}
/** A bounded executing turn. Readiness waits release it and re-admit at priority. */
export interface DigestExecution {
  readonly priority: DigestPriority;
  readonly workms: number;
  wait<T>(readiness: PromiseLike<T>, kind?: "readiness" | "io"): Promise<T>;
  /** Cleanup joins real I/O settlement before releasing an acquired permission. */
  join<T>(readiness: PromiseLike<T>): Promise<T>;
  /** Account bounded CPU work performed off-thread, excluding readiness waits. */
  charge(elapsedMs: number): void;
  /** Rows this step examined. Separates per-row work from fixed step cost. */
  rows?(count: number): void;
  readonly examined?: number;
}
export interface DigestSink {
  /** Plugin-private durable acknowledgement projection, no native I/O. */
  delivered?(
    ids: readonly string[],
    targets?: Readonly<Record<string, { parentID: string; runID: string }>>,
  ): import("./provider-reads.ts").DeliveryScalar[];
  identity: string;
  catalog(
    signal: AbortSignal,
  ): Promise<
    { entries: SessionMetadata[]; authoritative: boolean; hints?: string[] }
  >;
  step(
    job: DigestJob,
    budget: DigestBudget,
    signal: AbortSignal,
    execution: DigestExecution,
  ): Promise<string | undefined>;
  detail(
    id: string,
    turnID: string,
    signal: AbortSignal,
  ): Promise<TurnUsageSnapshot>;
  close(): void | Promise<void>;
}
export interface DigestSequence {
  snapshot: boolean;
  part: number;
  last: boolean;
}
export interface DigestPublication {
  sessionID: string;
  revision: number;
  delta: DigestDelta;
  sequence?: DigestSequence;
  /** A newly retained identity must be seeded before its first digest delta. */
  metadata?: SessionMetadata;
  /** Re-delivery of already committed state. The publication owner sends it
   * only if that revision has not been delivered, so replays stay quiet. */
  replay?: boolean;
}
