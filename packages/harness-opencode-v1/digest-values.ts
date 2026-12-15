// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelFact, TokenFact } from "@otk/contract";
import type { TurnTimingAccumulator } from "./native-turn-timing.ts";

/** Stored V1 scalar projection. Retained worker rows use this shape. */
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

export interface UsageSummary {
  calls: number;
  cost: number | null;
  tokens: TokenFact;
  time?: { start: number; end?: number };
  timing?: ReturnType<TurnTimingAccumulator["result"]>;
  contextPeak: number | null;
}

type DigestState = "digesting" | "ready" | "unavailable";
export interface HelperSummary {
  state: DigestState;
  revision: number;
  progress: Derived<{
    toolCount: number | null;
    current?: { name: string; title?: string; startedAt?: number };
    time?: { start: number; end?: number };
  }>;
}

export interface DigestDelta {
  summary: {
    refreshing?: boolean;
    stale?: boolean;
    error?: string;
    state: DigestState;
    revision: number;
    digestedAt?: number;
    nativeUpdatedAt?: number;
    messageCount?: number;
    total?: Derived<UsageSummary>;
    last?: Derived<{
      callID: string | null;
      agent?: string;
      model?: Required<ModelFact>;
      context?: TokenFact;
    }>;
  };
  helper?: HelperSummary | null;
  turns: { upsert: Record<string, Derived<UsageSummary>>; remove: string[] };
  deleted: { at: number; how: "otk" | "provider" } | null;
}
