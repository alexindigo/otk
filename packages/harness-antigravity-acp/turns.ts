// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact } from "@otk/contract";
import { text } from "./acp.ts";
import { Deadline, type TimingOptions } from "./deadline.ts";
import type { TurnFailure } from "./outcome.ts";
import type { Transcript } from "./transcript.ts";

export type RunSettlement = {
  interrupted?: boolean;
  failed?: boolean;
  tokens?: MessageFact["tokens"];
  failure?: TurnFailure;
};

type Phase = "pending" | "dispatched" | "cancelling" | "settled";

export function blocksPrompt(correlation: string) {
  return {
    state: "blocked",
    correlation,
    blocker: "native-busy",
  } as const;
}

/** Owns the boundary between local prompt preparation and native execution. */
export class TurnRun {
  readonly #preparation = new AbortController();
  readonly #retired = Promise.withResolvers<void>();
  readonly #tools = new Set<string>();
  #approvals = 0;
  #idle?: Deadline;
  #cancel?: Deadline;
  #phase: Phase = "pending";
  startedAt?: number;

  constructor(
    readonly id: string,
    private readonly timing?: TimingOptions,
    readonly continuation = false,
  ) {}

  get preparation() {
    return this.#preparation.signal;
  }

  get dispatched() {
    return this.#phase === "dispatched" || this.#phase === "cancelling";
  }

  get retired() {
    return this.#retired.promise;
  }

  dispatch(at: number) {
    this.#preparation.signal.throwIfAborted();
    this.startedAt = at;
    this.#phase = "dispatched";
  }

  cancel(): boolean {
    if (this.#phase === "pending") this.#preparation.abort();
    if (this.#phase !== "dispatched") return false;
    this.#phase = "cancelling";
    this.#idle?.clear();
    return true;
  }

  watchInactivity(expired: () => void) {
    this.#idle = new Deadline(
      this.continuation
        ? this.timing?.quietms ?? 120_000
        : this.timing?.inactivityms ?? 900_000,
      expired,
      this.timing?.scheduler,
    );
    this.#activity();
  }

  watchCancel(expired: () => void) {
    this.#cancel = new Deadline(
      this.continuation
        ? this.timing?.settlems ?? 3_000
        : this.timing?.cancelms ?? 15_000,
      expired,
      this.timing?.scheduler,
    );
    this.#cancel.reset();
  }

  update(update: Record<string, unknown>, transcript?: Transcript) {
    const id = text(update.toolCallId);
    if (id) {
      const status = transcript?.tool(id)?.status;
      if (status === "pending" || status === "running") this.#tools.add(id);
      else this.#tools.delete(id);
    }
    this.#activity(update.sessionUpdate === "usage_update");
  }

  approval(delta: 1 | -1) {
    this.#approvals += delta;
    this.#activity();
  }

  #activity(usage = false) {
    const timer = this.#idle;
    if (!timer || this.#phase !== "dispatched") return;
    const waiting = this.#approvals > 0 || this.#tools.size > 0;
    if (waiting) timer.pause();
    timer.reset(
      this.continuation
        ? usage && !waiting
          ? this.timing?.settlems ?? 3_000
          : this.timing?.quietms ?? 120_000
        : undefined,
    );
    if (!waiting) timer.resume();
  }

  retire() {
    this.#retired.resolve();
  }

  settle() {
    this.#phase = "settled";
    this.#idle?.clear();
    this.#cancel?.clear();
  }
}
