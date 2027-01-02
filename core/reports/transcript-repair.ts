// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, SessionID } from "@otk/contract";
import type { MessagePage, MessagePolicy } from "@otk/protocol";

export type RepairTarget =
  | { kind: "parts"; parts: ReadonlySet<string> }
  | { kind: "message" }
  | { kind: "unkeyed" };

type RepairState = "recovering" | "unavailable" | "ready";
type RepairKey = { session: SessionID; messageID: string };
type Repair = RepairKey & {
  generation: number;
  parts: Set<string>;
  state: RepairState;
  keyedParts?: true;
  messageBody?: true;
  /** Armed by the reply's terminal edge; only this read can settle the work. */
  terminal?: true;
  /** A non-terminal point is applied; deltas wait for the terminal read. */
  checkpointed?: true;
  deferred?: true;
  awaitingEvidence?: true;
  checkpoint?: string;
  controller?: AbortController;
};

export interface TranscriptRepairOptions {
  policy: Pick<MessagePolicy, "recoveryconcurrency" | "recoverypending">;
  wanted(session: SessionID): boolean;
  read(key: RepairKey, signal: AbortSignal): Promise<MessageFact | undefined>;
  apply(
    key: RepairKey,
    fact: MessageFact,
    target?: RepairTarget,
  ): boolean | "pending";
  /** A settled native point ends repair without waiting for a terminal edge. */
  settled?(fact: MessageFact): boolean;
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
  readonly #overflow = new Map<SessionID, { reconciledTerminal: boolean }>();
  readonly #running = new Set<Promise<void>>();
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

  has(session: SessionID, messageID: string): boolean {
    return this.#work.has(this.#key({ session, messageID }));
  }

  /** Schedule a deferred message-body repair when a missing message header is
   * explicitly reported or a reply reaches its terminal edge without a body. */
  requestMessage(session: SessionID, messageID: string): void {
    if (!this.options.wanted(session) || this.#overflow.has(session)) return;
    const key = this.#key({ session, messageID });
    const previous = this.#work.get(key);
    if (previous) {
      previous.messageBody = true;
      return;
    }
    let pending = 0;
    for (const work of this.#work.values()) {
      pending += Math.max(1, work.parts.size);
    }
    if (pending >= this.options.policy.recoverypending) {
      this.release(session);
      this.#overflow.set(session, { reconciledTerminal: false });
      this.options.reconcile(session);
      return;
    }
    const work: Repair = {
      session,
      messageID,
      generation: ++this.#serial,
      parts: new Set(),
      state: "recovering",
      messageBody: true,
      deferred: true,
    };
    this.#work.set(key, work);
    if (!this.#scheduled) {
      this.#scheduled = true;
      queueMicrotask(this.#admitReported.bind(this));
    }
  }

  /** Cancel a pure message-body repair once a live message.upsert supplies
   * the body or the message is removed. Part-scoped repairs remain owned until
   * their parts settle. */
  supersedeMessage(session: SessionID, messageID: string): void {
    const key = this.#key({ session, messageID });
    const work = this.#work.get(key);
    if (!work?.messageBody || work.parts.size > 0) return;
    this.#work.delete(key);
    work.controller?.abort();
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
    const additional = previous && previous.parts.size === 0 ? 0 : 1;
    let pending = 0;
    for (const work of this.#work.values()) {
      pending += Math.max(1, work.parts.size);
    }
    if (pending + additional > this.options.policy.recoverypending) {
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
    if (!deferred) work.deferred = undefined;
    work.parts.add(partID);
    this.#work.set(key, work);
    this.options.publish(work, partID, work.generation, work.state);
    return work;
  }

  /** Deltas for a recovering part never rearm it; the repair point owns it. */
  owns(session: SessionID, messageID: string, partID: string): boolean {
    const work = this.#work.get(this.#key({ session, messageID }));
    return work !== undefined && work.state !== "ready" &&
      work.parts.has(partID);
  }

  /** The reply's terminal edge arms one terminal re-read of each open repair. */
  terminal(session: SessionID, messageID?: string): void {
    const overflow = this.#overflow.get(session);
    if (overflow) {
      if (!overflow.reconciledTerminal) {
        overflow.reconciledTerminal = true;
        this.options.reconcile(session);
      }
      return;
    }
    if (!this.options.wanted(session)) return;
    for (const [key, work] of this.#work) {
      if (
        work.session !== session || work.state === "ready" || work.terminal ||
        (messageID !== undefined && work.messageID !== messageID)
      ) continue;
      work.controller?.abort();
      const next: Repair = {
        ...work,
        terminal: true,
        deferred: undefined,
        checkpointed: undefined,
        awaitingEvidence: undefined,
        controller: undefined,
        generation: ++this.#serial,
      };
      this.#work.set(key, next);
      this.#state(next, "recovering");
    }
    this.#admit();
  }

  /** A distinct live checkpoint may retry a failed read but never supplies deltas. */
  checkpoint(session: SessionID, fact: MessageFact): void {
    const work = this.#work.get(this.#key({ session, messageID: fact.id }));
    if (!work) return;
    const { parts: _parts, ...header } = fact;
    const checkpoint = fact.revision ?? JSON.stringify(header);
    if (work.checkpoint === checkpoint) return;
    work.checkpoint = checkpoint;
    if (work.state !== "unavailable" || !this.options.wanted(session)) return;
    this.#retry(work);
    this.#admit();
  }

  #retry(work: Repair): void {
    work.generation = ++this.#serial;
    work.awaitingEvidence = undefined;
    work.checkpointed = undefined;
    this.#state(work, "recovering");
  }

  retry(session: SessionID): void {
    if (!this.options.wanted(session)) return;
    if (this.#overflow.delete(session)) this.options.reconcile(session);
    for (const work of this.#work.values()) {
      if (work.session !== session || work.state !== "unavailable") continue;
      this.#retry(work);
    }
    this.#admit();
  }

  /** A newer native fact supersedes a keyed point read, for one part or its message. */
  supersede(session: SessionID, messageID: string, partID?: string): void {
    const key = this.#key({ session, messageID });
    const work = this.#work.get(key);
    if (!work?.keyedParts) return;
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
        work.deferred || work.awaitingEvidence || work.state !== "recovering" ||
        work.controller || work.checkpointed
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
    const target: RepairTarget = work.parts.size > 0
      ? work.keyedParts
        ? { kind: "parts", parts: work.parts }
        : { kind: "unkeyed" }
      : { kind: "message" };
    const isPureMessage = () =>
      work.messageBody === true && work.parts.size === 0;
    try {
      const fact = await this.options.read(work, signal);
      if (signal.aborted || this.#work.get(key) !== work) return;
      const acquired = fact?.id === work.messageID &&
        this.options.apply(work, fact, target);
      if (acquired === "pending") work.awaitingEvidence = true;
      else if (!acquired) {
        if (isPureMessage()) {
          if (this.#work.get(key) === work) this.#work.delete(key);
          this.options.reconcile(work.session);
        } else {
          this.#state(work, "unavailable");
        }
      } else if (isPureMessage()) {
        // Header delivered and live state seeded; no parts owned -> retire
        // immediately so no lingering checkpointed entry can freeze later part
        // gaps.
        if (this.#work.get(key) === work) this.#work.delete(key);
      } else if (target.kind === "message") {
        // Part gaps (keyed or unkeyed) arrived while the header read was in
        // flight: do not mark checkpointed; clear deferred so finally #admit()
        // immediately runs a part-scoped or unkeyed read for work.parts.
        work.deferred = undefined;
      } else if (
        work.terminal ||
        (this.options.settled ? this.options.settled(fact) : true)
      ) {
        this.#state(work, "ready");
        if (this.#work.get(key) === work) this.#work.delete(key);
      } else work.checkpointed = true;
    } catch (error) {
      if (signal.aborted || this.#work.get(key) !== work) return;
      if (isPureMessage()) {
        if (this.#work.get(key) === work) this.#work.delete(key);
        this.options.reconcile(work.session);
      } else {
        this.#state(work, "unavailable");
      }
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
