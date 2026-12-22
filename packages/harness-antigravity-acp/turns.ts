// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact } from "@otk/contract";
import type { TurnFailure } from "./outcome.ts";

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
  #phase: Phase = "pending";
  startedAt?: number;

  constructor(readonly id: string) {}

  get preparation() {
    return this.#preparation.signal;
  }

  get dispatched() {
    return this.#phase === "dispatched" || this.#phase === "cancelling";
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
    return true;
  }

  settle() {
    this.#phase = "settled";
  }
}
