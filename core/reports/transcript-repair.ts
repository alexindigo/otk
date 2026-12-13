// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, SessionID } from "@otk/contract";
import type { MessagePage, MessagePolicy } from "@otk/protocol";

type RepairState = "recovering" | "unavailable" | "ready";
type RepairKey = { session: SessionID; messageID: string };
type Repair = RepairKey & {
  generation: number;
  parts: Set<string>;
  state: RepairState;
  keyedParts?: true;
  terminal?: true;
  deferred?: true;
  controller?: AbortController;
};

export interface TranscriptRepairOptions {
  policy: Pick<MessagePolicy, "recoveryconcurrency" | "recoverypending">;
  wanted(session: SessionID): boolean;
  read(key: RepairKey, signal: AbortSignal): Promise<MessageFact | undefined>;
  apply(
    key: RepairKey,
    fact: MessageFact,
    parts?: ReadonlySet<string>,
  ): boolean;
  publish(
    key: RepairKey,
    partID: string,
    generation: number,
    state: RepairState,
  ): void;
  reconcile(session: SessionID): void;
  failed(session: SessionID, error: unknown): void;
}

/** Repair owns only viewer work. Live reports and page reads keep their lifetimes. */
export class TranscriptRepair {
  readonly #work = new Map<string, Repair>();
  readonly #overflow = new Map<SessionID, { reconciledTerminal: boolean }>();
  readonly #running = new Map<string, Promise<void>>();
  #serial = 0;
  #scheduled = false;

  constructor(readonly options: TranscriptRepairOptions) {}

  #key({ session, messageID }: RepairKey): string {
    return JSON.stringify([session, messageID]);
  }

  request(
    session: SessionID,
    messageID: string,
    partID: string,
    keyedParts?: true,
  ): void {
    if (this.#request(session, messageID, partID, keyedParts)) this.#admit();
  }

  /** Coalesce reported gaps before consuming a read slot for a native burst. */
  requestReported(session: SessionID, messageID: string, partID: string): void {
    const work = this.#request(session, messageID, partID, true, true);
    if (!work?.deferred || this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(this.#admitReported.bind(this));
  }

  #admitReported(): void {
    this.#scheduled = false;
    for (const work of this.#work.values()) work.deferred = undefined;
    this.#admit();
  }

  #request(
    session: SessionID,
    messageID: string,
    partID: string,
    keyedParts?: true,
    deferred?: true,
  ): Repair | undefined {
    if (!this.options.wanted(session) || this.#overflow.has(session)) return;
    const key = this.#key({ session, messageID });
    const previous = this.#work.get(key);
    if (previous && keyedParts) previous.keyedParts = true;
    if (previous?.parts.has(partID)) return;
    let pending = 0;
    for (const work of this.#work.values()) pending += work.parts.size;
    if (pending >= this.options.policy.recoverypending) {
      this.release(session);
      this.#overflow.set(session, { reconciledTerminal: false });
      this.options.reconcile(session);
      return;
    }
    const work = previous ?? {
      session,
      messageID,
      generation: ++this.#serial,
      parts: new Set<string>(),
      state: "recovering",
      keyedParts,
      deferred,
    };
    work.parts.add(partID);
    this.#work.set(key, work);
    this.options.publish(work, partID, work.generation, work.state);
    return work;
  }

  terminal(session: SessionID, messageID: string): void {
    const overflow = this.#overflow.get(session);
    if (overflow) {
      if (!overflow.reconciledTerminal) {
        overflow.reconciledTerminal = true;
        this.options.reconcile(session);
      }
      return;
    }
    const key = this.#key({ session, messageID });
    const work = this.#work.get(key);
    if (!work || work.terminal) return;
    work.controller?.abort();
    const next: Repair = {
      ...work,
      terminal: true,
      generation: ++this.#serial,
      controller: undefined,
    };
    this.#work.set(key, next);
    this.#state(next, "recovering");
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

  /** A newer native fact supersedes a point read, for one part or its message. */
  supersede(session: SessionID, messageID: string, partID?: string): void {
    const key = this.#key({ session, messageID });
    const work = this.#work.get(key);
    if (!work) return;
    if (partID !== undefined) {
      if (!work.parts.delete(partID)) return;
      if (work.state !== "ready") {
        this.options.publish(work, partID, work.generation, "ready");
      }
      if (work.parts.size) return;
    } else if (work.state !== "ready") this.#state(work, "ready");
    this.#work.delete(key);
    work.controller?.abort();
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
        work.deferred || work.state !== "recovering" || this.#running.has(key)
      ) continue;
      work.controller = new AbortController();
      const task = this.#read(key, work, work.controller.signal).finally(
        function settle(this: TranscriptRepair) {
          this.#running.delete(key);
          this.#admit();
        }.bind(this),
      );
      this.#running.set(key, task);
    }
  }

  async #read(key: string, work: Repair, signal: AbortSignal): Promise<void> {
    try {
      const fact = await this.options.read(work, signal);
      if (signal.aborted || this.#work.get(key) !== work) return;
      if (
        fact?.id === work.messageID &&
        this.options.apply(work, fact, work.keyedParts ? work.parts : undefined)
      ) {
        this.#state(work, "ready");
      } else this.#state(work, "unavailable");
    } catch (error) {
      if (signal.aborted || this.#work.get(key) !== work) return;
      this.#state(work, "unavailable");
      this.options.failed(work.session, error);
    } finally {
      work.controller = undefined;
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
    await Promise.all([...this.#running.values()]);
  }
}
