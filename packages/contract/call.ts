// SPDX-License-Identifier: LGPL-3.0-only

/** Draft 9 A12: per-call cancellation and an optional effect lifetime.
 * @implementedBy otk
 */
export interface Call {
  readonly signal: AbortSignal;
  readonly operation?: Operation;
}

/** Draft 9 A12: an abort before the effect fence is clean; after it reconcile before retry.
 * @implementedBy otk
 */
export interface Operation {
  beforeEffect(): Promise<void>;
  checkpoint(input: { kind: string; data: unknown }): Promise<void>;
  progress(input: { text: string }): void;
  wait<T>(input: { until: Promise<T> }): Promise<T>;
  readonly intent: string;
}
