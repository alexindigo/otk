// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeIndexWitness } from "@otk/harness";
import type { Envelope } from "./types.ts";

export type LiveCreate = {
  event: Envelope;
  witness: NativeIndexWitness;
  bytes: number;
};

/** Only the parser offers rows; one ordered task owns each flush. Active rows
 * remain charged until their ordered handlers and publication joins finish. */
export class LiveCreatePackets {
  #queue: LiveCreate[] = [];
  #active?: Promise<void>;
  #count = 0;
  #bytes = 0;
  #requested = false;

  constructor(
    readonly eventLimit: number,
    readonly textBudget: number,
    readonly current: () => boolean,
    readonly dispatch: (rows: readonly LiveCreate[]) => Promise<void>,
    readonly failed: (error: unknown) => void,
  ) {}

  offer(row: LiveCreate): Promise<void> | undefined {
    if (!this.current()) return;
    if (
      this.#count === this.eventLimit ||
      this.#bytes + row.bytes > this.textBudget
    ) {
      // The parser holds this one overflow row until capacity returns.
      this.flush();
      return this.#active!.then(() => this.offer(row));
    }
    this.#queue.push(row);
    this.#count++;
    this.#bytes += row.bytes;
    if (this.#count === this.eventLimit || this.#bytes === this.textBudget) {
      this.flush();
      return this.#active;
    }
  }

  flush(): void {
    if (!this.#queue.length || !this.current()) return;
    this.#requested = true;
    if (this.#active) return;
    const rows = this.#queue;
    this.#queue = [];
    this.#requested = false;
    this.#active = this.dispatch(rows).catch(this.failed).finally(() => {
      this.#count -= rows.length;
      for (const row of rows) this.#bytes -= row.bytes;
      this.#active = undefined;
      if (this.#requested) this.flush();
    });
  }

  join(): Promise<void> | undefined {
    this.flush();
    return this.#active?.then(() => this.join());
  }

  async stop(): Promise<void> {
    this.#queue = [];
    this.#requested = false;
    await this.#active;
  }
}
