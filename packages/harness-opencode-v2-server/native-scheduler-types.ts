// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestPolicy } from "./native-policies.ts";

/** Inclusive oldest message under the source's collection creation clock. */
export interface DigestBoundary {
  messageID: string;
  created: number;
}
/** The configured batch remains the owner; at most eight time-budget subdivisions
 * retain amortized native reads instead of degenerating into one query per row. */
export function digestRowFloor(policy: Pick<DigestPolicy, "batch">): number {
  return Math.max(1, Math.ceil(policy.batch / 8));
}
export interface DigestScope {
  directory?: string;
  sessions: string[];
  pendingPage?: boolean;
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
  wait<T>(
    readiness: PromiseLike<T>,
    kind?: "readiness" | "io",
    discard?: (value: T) => void,
  ): Promise<T>;
  /** Cleanup joins real I/O settlement before releasing an acquired permission. */
  join<T>(readiness: PromiseLike<T>): Promise<T>;
  /** Account bounded CPU work performed off-thread, excluding readiness waits. */
  charge(elapsedMs: number): void;
  /** Rows this step examined. Separates per-row work from fixed step cost. */
  rows?(count: number): void;
  readonly examined?: number;
}
export interface DirtySession {
  sessionID: string;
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
}
export interface DigestSink {
  identity: string;
  step(
    job: DigestJob,
    budget: DigestBudget,
    signal: AbortSignal,
    execution: DigestExecution,
  ): Promise<string | undefined>;
  close(): void | Promise<void>;
}
