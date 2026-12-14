// SPDX-License-Identifier: LGPL-3.0-only
/** Knowledge belongs to the derived unit, independently of refresh activity. */
export type Derived<T> =
  | { state: "pending" }
  | { state: "unavailable" }
  | {
    state: "known";
    value: T;
    final: boolean;
    witness: { source: string; revision: number };
  };
export function knownDerived<T>(
  value: T,
  source: string,
  revision: number,
  final = false,
  previous?: Derived<T>,
): Derived<T> {
  if (previous?.state === "known") {
    if (
      previous.witness.source === source && previous.final === final &&
      JSON.stringify(previous.value) === JSON.stringify(value)
    ) return previous;
    revision = previous.witness.revision + 1;
  }
  return { state: "known", value, final, witness: { source, revision } };
}
export function derivedValue<T>(result: Derived<T> | undefined): T | undefined {
  return result?.state === "known" ? result.value : undefined;
}

/** Helper scan evidence is kept in the adapter's own persisted projection. */
export interface HelperSummary {
  state: "digesting" | "ready" | "unavailable";
  revision: number;
  progress: Derived<HelperProgress>;
}
export interface HelperProgress {
  toolCount: number | null;
  current?: { name: string; title?: string; startedAt?: number };
  time?: { start: number; end?: number };
}
