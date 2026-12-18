// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, SessionID } from "@otk/contract";
import type { MessagePage, MessagePolicy } from "@otk/protocol";

type RepairState = "recovering" | "unavailable" | "ready";
type RepairKey = { session: SessionID; messageID: string };
type Repair = RepairKey & {
  generation: number;
  parts: Set<string>;
  state: RepairState;
  /** Armed by the reply's terminal edge; only this read can settle the work. */
  terminal?: true;
  /** A non-terminal point is applied; deltas wait for the terminal read. */
  checkpointed?: true;
  controller?: AbortController;
};

export interface TranscriptRepairOptions {
  policy: Pick<MessagePolicy, "recoveryconcurrency" | "recoverypending">;
  wanted(session: SessionID): boolean;
  read(key: RepairKey, signal: AbortSignal): Promise<MessageFact | undefined>;
  apply(key: RepairKey, fact: MessageFact): boolean;
  /** A settled native point ends repair without waiting for a terminal edge. */
  settled(fact: MessageFact): boolean;
  publish(
    key: RepairKey,
    partID: string,
    generation: number,
    state: RepairState,
  ): void;
  reconcile(session: SessionID): void;
  failed(session: SessionID, error: unknown): void;
}

/** Repair owns only viewer work. Live reports and page reads keep their lifetimes.
 * A non-terminal point keeps the part recovering until the terminal re-read. */
export class TranscriptRepair {
  readonly #work = new Map<string, Repair>();
  readonly #overflow = new Set<SessionID>();
  readonly #running = new Set<Promise<void>>();
  #serial = 0;

  constructor(readonly options: TranscriptRepairOptions) {}

  #key({ session, messageID }: RepairKey): string {
    return JSON.stringify([session, messageID]);
  }

  request(session: SessionID, messageID: string, partID: string): void {
    if (!this.options.wanted(session) || this.#overflow.has(session)) return;
    const key = this.#key({ session, messageID });
    const previous = this.#work.get(key);
    if (previous?.parts.has(partID)) return;
    let pending = 0;
    for (const work of this.#work.values()) pending += work.parts.size;
    if (pending >= this.options.policy.recoverypending) {
      this.release(session);
      this.#overflow.add(session);
      this.options.reconcile(session);
      return;
    }
    const work = previous ?? {
      session,
      messageID,
      generation: ++this.#serial,
      parts: new Set<string>(),
      state: "recovering",
    };
    work.parts.add(partID);
    this.#work.set(key, work);
    this.options.publish(work, partID, work.generation, work.state);
    this.#admit();
  }

  /** Deltas for a recovering part never rearm it; the repair point owns it. */
  owns(session: SessionID, messageID: string, partID: string): boolean {
    const work = this.#work.get(this.#key({ session, messageID }));
    return work !== undefined && work.state !== "ready" &&
      work.parts.has(partID);
  }

  /** The reply's terminal edge arms one terminal re-read of each open repair. */
  terminal(session: SessionID, messageID?: string): void {
    if (!this.options.wanted(session)) return;
    for (const work of this.#work.values()) {
      if (
        work.session !== session || work.state === "ready" || work.terminal ||
        (messageID !== undefined && work.messageID !== messageID)
      ) continue;
      work.controller?.abort();
      work.controller = undefined;
      work.terminal = true;
      work.checkpointed = undefined;
      work.generation = ++this.#serial;
      this.#state(work, "recovering");
    }
    this.#admit();
  }

  retry(session: SessionID): void {
    if (!this.options.wanted(session)) return;
    if (this.#overflow.delete(session)) this.options.reconcile(session);
    for (const work of this.#work.values()) {
      if (work.session !== session || work.state !== "unavailable") continue;
      work.generation = ++this.#serial;
      this.#state(work, "recovering");
    }
    this.#admit();
  }

  #state(work: Repair, state: RepairState): void {
    work.state = state;
    for (const part of work.parts) {
      this.options.publish(work, part, work.generation, state);
    }
  }

  snapshot(session: SessionID): MessagePage["recovering"] {
    const result: MessagePage["recovering"] = [];
    for (const work of this.#work.values()) {
      if (work.session !== session || work.state === "ready") continue;
      for (const partID of work.parts) {
        result.push({
          messageID: work.messageID,
          partID,
          generation: work.generation,
          state: work.state,
        });
      }
    }
    return result;
  }

  #admit(): void {
    for (const [key, work] of this.#work) {
      if (this.#running.size >= this.options.policy.recoveryconcurrency) break;
      if (
        work.state !== "recovering" || work.controller || work.checkpointed
      ) continue;
      work.controller = new AbortController();
      const task = this.#read(key, work, work.controller.signal).finally(
        function settle(this: TranscriptRepair) {
          this.#running.delete(task);
          this.#admit();
        }.bind(this),
      );
      this.#running.add(task);
    }
  }

  async #read(key: string, work: Repair, signal: AbortSignal): Promise<void> {
    try {
      const fact = await this.options.read(work, signal);
      if (signal.aborted || this.#work.get(key) !== work) return;
      if (fact?.id !== work.messageID || !this.options.apply(work, fact)) {
        this.#state(work, "unavailable");
      } else if (work.terminal || this.options.settled(fact)) {
        this.#state(work, "ready");
      } else work.checkpointed = true;
    } catch (error) {
      if (signal.aborted || this.#work.get(key) !== work) return;
      this.#state(work, "unavailable");
      this.options.failed(work.session, error);
    } finally {
      if (work.controller?.signal === signal) work.controller = undefined;
    }
  }

  release(session?: SessionID): void {
    for (const [key, work] of this.#work) {
      if (session !== undefined && work.session !== session) continue;
      this.#work.delete(key);
      work.controller?.abort();
    }
    if (session === undefined) this.#overflow.clear();
    else this.#overflow.delete(session);
  }

  async stop(): Promise<void> {
    this.release();
    await Promise.all([...this.#running]);
  }
}
