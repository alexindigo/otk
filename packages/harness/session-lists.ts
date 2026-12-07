// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionListInput, SessionMetadata } from "@otk/protocol";
import type { ProviderReadCodec } from "./provider-reads.ts";
export interface SessionListResult {
  items: SessionMetadata[];
  older: string | null;
  generation: string;
}
type SessionListReadOutcome =
  | { kind: "current"; value: SessionListResult }
  | { kind: "superseded"; generation: string }
  | { kind: "failed"; error: unknown };

/** A generation change retires the attempt, not its first-page demand. */
export async function settleSessionListRead(options: {
  signal: AbortSignal;
  generation: () => string;
  read: (
    generation: string,
    acceptSource: () => string,
  ) => Promise<SessionListResult>;
  store: (value: SessionListResult) => void;
  retiredContinuation?: () => Error;
}): Promise<SessionListResult> {
  const { signal, generation, read, store, retiredContinuation } = options;
  let admitted = generation();
  for (;;) {
    signal.throwIfAborted();
    let outcome: SessionListReadOutcome;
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

export interface SessionListReadKinds {
  "sessions.list": {
    input: SessionListInput;
    result: SessionListResult;
    chunk: SessionListResult;
  };
}
export const sessionListReadCodec: ProviderReadCodec<"sessions.list"> = {
  *chunks(value, rows) {
    for (
      let offset = 0;
      offset < value.items.length || offset === 0;
      offset += rows
    ) {
      yield { ...value, items: value.items.slice(offset, offset + rows) };
    }
  },
  create() {
    let value: SessionListResult | undefined;
    return {
      append(chunk) {
        if (
          value &&
          (value.generation !== chunk.generation || value.older !== chunk.older)
        ) {
          throw new Error("Session list authority changed during transfer");
        }
        value = value
          ? { ...value, items: [...value.items, ...chunk.items] }
          : chunk;
      },
      finish() {
        if (!value) throw new Error("Missing session list result");
        return value;
      },
    };
  },
};
