// SPDX-License-Identifier: LGPL-3.0-only
type ReadOutcome<T> =
  | { kind: "current"; value: T }
  | { kind: "superseded"; generation: string }
  | { kind: "failed"; error: unknown };

/** A generation change retires the attempt, not its first-page demand. */
export async function settleSessionListRead<T>(options: {
  signal: AbortSignal;
  generation: () => string;
  read: (
    generation: string,
    acceptSource: () => string,
  ) => Promise<T>;
  store: (value: T) => void;
  retiredContinuation?: () => Error;
}): Promise<T> {
  const { signal, generation, read, store, retiredContinuation } = options;
  let admitted = generation();
  for (;;) {
    signal.throwIfAborted();
    let outcome: ReadOutcome<T>;
    try {
      // Source preparation may itself establish a new generation. Until that
      // source is accepted, failures still belong to the preparation snapshot.
      const value = await read(admitted, () => admitted = generation());
      outcome = { kind: "current", value };
    } catch (error) {
      outcome = { kind: "failed", error };
    }
    signal.throwIfAborted();
    const observed = generation();
    if (observed !== admitted) {
      outcome = { kind: "superseded", generation: observed };
    }
    switch (outcome.kind) {
      case "current":
        store(outcome.value);
        return outcome.value;
      case "failed":
        throw outcome.error;
      case "superseded":
        if (retiredContinuation) throw retiredContinuation();
        // Owners issue a fresh token on each reset and never reinstate one.
        admitted = outcome.generation;
    }
  }
}
