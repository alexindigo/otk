// SPDX-License-Identifier: LGPL-3.0-only
import type { DeliveredEvidence } from "@otk/protocol";
import type { DeliveryWitness, ProviderReadPort } from "./provider-reads.ts";

interface ScanWork {
  key: string;
  parentID: string;
  witness?: DeliveryWitness;
  after?: string;
  refresh: boolean;
  live: boolean;
}

/** Metadata-only, coalesced parent work. Native codecs and durable cursors stay
 * in the selected worker plugin. No browser/content demand is involved. */
export class DeliveryBackfill {
  #history = new Map<string, ScanWork>();
  #live = new Map<string, ScanWork>();
  #active?: ScanWork;
  #task?: Promise<void>;
  #controller = new AbortController();
  constructor(
    readonly port: ProviderReadPort,
    readonly publish: (
      parent: string,
      updates: readonly { id: string; delivered: DeliveredEvidence }[],
      reset: boolean,
      invalidated: readonly string[],
    ) => void,
    readonly diagnostic: (error: unknown) => void,
  ) {}
  request(parentID: string, refresh = false): void {
    this.#request(parentID, parentID, refresh);
  }
  record(parentID: string, witness: DeliveryWitness): void {
    this.#request(
      JSON.stringify([parentID, witness.id, witness.call]),
      parentID,
      false,
      witness,
    );
  }
  #request(
    key: string,
    parentID: string,
    refresh: boolean,
    witness?: DeliveryWitness,
  ): void {
    if (this.#controller.signal.aborted) return;
    const active = this.#active?.key === key ? this.#active : undefined;
    const work = active ?? this.#live.get(key) ?? this.#history.get(key) ?? {
      key,
      parentID,
      witness,
      refresh: false,
      live: !!witness,
    };
    if (refresh) {
      work.refresh = true;
      work.live = true;
      this.#history.delete(key);
    }
    if (!active) this.#enqueue(work);
    this.#start();
  }
  #start(): void {
    this.#task ??= Promise.resolve().then(() => this.#drain()).finally(() => {
      this.#task = undefined;
      if (this.#live.size || this.#history.size) this.#start();
    });
  }
  #enqueue(work: ScanWork): void {
    (work.live ? this.#live : this.#history).set(work.key, work);
  }
  async #drain(): Promise<void> {
    const signal = this.#controller.signal;
    let preferLive = true;
    while (!signal.aborted && (this.#live.size || this.#history.size)) {
      // Schedule pages, not entire parents. Live receipts can overtake a cold
      // backlog without starving history, even if live requests keep arriving.
      const live: boolean = this.#live.size > 0 &&
        (preferLive || this.#history.size === 0);
      const queue = live ? this.#live : this.#history;
      const work = this.#active = queue.values().next().value!;
      const { parentID, after, witness } = work;
      queue.delete(work.key);
      preferLive = !live;
      const refresh = after === undefined && work.refresh;
      if (refresh) work.refresh = false;
      try {
        const page = await this.port.read("supervision.deliveries", {
          parentID,
          ...(witness ? { witness } : { after, refresh }),
        }, {
          owner: "supervision-delivery",
          priority: live ? "attention" : "background",
          signal,
        });
        signal.throwIfAborted();
        this.publish(
          parentID,
          page.updates,
          page.reset === true,
          page.invalidated ?? [],
        );
        work.after = page.after;
        // If the worker resumed a durable cursor, it did not apply this
        // refresh. Finish that pass, then recheck results behind its cursor.
        if (refresh && page.after !== undefined && !page.reset) {
          work.refresh = true;
        }
        if (work.after !== undefined || work.refresh) this.#enqueue(work);
      } catch (error) {
        if (!signal.aborted) {
          this.diagnostic(error);
          if (witness) this.request(parentID, true);
          // Do not spin on an unavailable read; preserve a new request that
          // arrived while it was in flight.
          if (work.refresh) {
            work.after = undefined;
            this.#enqueue(work);
          }
        }
      } finally {
        this.#active = undefined;
      }
      // Every chunk relinquishes its worker turn and publication credit.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  async stop(): Promise<void> {
    this.#controller.abort();
    this.#live.clear();
    this.#history.clear();
    this.port.release("supervision-delivery");
    await this.#task;
  }
}
