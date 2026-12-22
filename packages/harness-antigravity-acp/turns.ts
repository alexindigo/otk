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

  constructor(readonly id: string, private readonly timing?: TimingOptions) {}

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
      this.timing?.inactivityms ?? 900_000,
      expired,
      this.timing?.scheduler,
    );
    this.#activity();
  }

  watchCancel(expired: () => void) {
    this.#cancel = new Deadline(
      this.timing?.cancelms ?? 15_000,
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
    this.#activity();
  }

  approval(delta: 1 | -1) {
    this.#approvals += delta;
    this.#activity();
  }

  #activity() {
    const timer = this.#idle;
    if (!timer || this.#phase !== "dispatched") return;
    if (this.#approvals || this.#tools.size) timer.pause();
    timer.reset();
    if (!this.#approvals && !this.#tools.size) timer.resume();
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
