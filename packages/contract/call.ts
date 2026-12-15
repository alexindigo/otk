// SPDX-License-Identifier: LGPL-3.0-only

/** Draft 9 A12: per-call cancellation and an optional effect lifetime.
 * @implementedBy otk
 */
export interface Call {
  readonly signal: AbortSignal;
  readonly operation?: Operation;
}

/** Draft 9 A12. @implementedBy adapter */
export interface CheckpointInput {
  kind: string;
  data: unknown;
}

/** Draft 9 A12. @implementedBy adapter */
export interface ProgressInput {
  text: string;
}

/** Draft 9 A12. @implementedBy adapter */
export interface WaitInput<T> {
  until: Promise<T>;
}

/** Draft 9 A12: an abort before the effect fence is clean; after it reconcile before retry.
 * @implementedBy otk
 */
export interface Operation {
  beforeEffect(): Promise<void>;
  checkpoint(input: CheckpointInput): Promise<void>;
  progress(input: ProgressInput): void;
  wait<T>(input: WaitInput<T>): Promise<T>;
  readonly intent: string;
  /** Submitting surface when captured with the intent. */
  readonly origin?: "composer" | "palette" | "api";
}
