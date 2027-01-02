// SPDX-License-Identifier: LGPL-3.0-only
import { markdown, StreamBuffers } from "@otk/content";
import {
  ContentReplay,
  type StreamingTextPart,
  type TextCheckpoint,
  type TextPartIdentity,
  type TranscriptIngress,
  type TranscriptObservation,
} from "@otk/harness";
import {
  type ClockedContent,
  type ContentClock,
  type ContentOp,
  isAssistantTerminal,
  type Message,
  type MessagePage,
  type MessagePolicy,
  type Part,
  randomID,
} from "@otk/protocol";
import {
  type RawHeldContent,
  rawHeldContent,
  rawHeldPage,
} from "./held-transcript-input.ts";

type Emit = (id: string, event: ContentOp, clock?: ContentClock) => void;
type Retain = (id: string, op: RawHeldContent, existing: boolean) => void;
type DirtyPart = {
  sessionID: string;
  messageID: string;
  partID: string;
  timer: ReturnType<typeof setTimeout>;
};

/** The producer's source, published view and numbered replay share a lifetime. */
export class TranscriptPublication implements TranscriptIngress {
  readonly replay: ContentReplay;
  #text = new StreamBuffers();
  #emit?: Emit;
  #decoratePart?: (part: Part, messageID: string) => Part;
  #held?: Retain;
  #dirty = new Map<string, DirtyPart>();

  constructor(policy: Pick<MessagePolicy, "replayops" | "replaybytes">) {
    this.replay = new ContentReplay({
      ...policy,
      nonce: randomID,
      emit: (id, event, clock) => this.#emit?.(id, event, clock),
    });
  }

  get size(): number {
    return this.#text.size;
  }

  /** A native page cannot append a numbered suffix to an unproven base. */
  pageCatchup(
    events: readonly ClockedContent[],
    recovering: MessagePage["recovering"],
  ): ClockedContent[] {
    const replacements = new Map<string, number>();
    events.forEach(({ event }, index) => {
      if (event.op === "part.upsert") {
        replacements.set(`${event.messageID}/${event.part.id}`, index);
      } else if (event.op === "part.remove") {
        replacements.set(`${event.messageID}/${event.partID}`, index);
      }
    });
    return events.filter(({ event }, index) => {
      if (event.op !== "part.blocks") return true;
      if (
        (replacements.get(`${event.messageID}/${event.partID}`) ?? -1) <= index
      ) {
        recovering.push({
          messageID: event.messageID,
          partID: event.partID,
          generation: event.stream.generation,
        });
      }
      return false;
    });
  }

  bind(
    emit: Emit,
    decoratePart?: (part: Part, messageID: string) => Part,
  ): void {
    this.#emit = emit;
    this.#decoratePart = decoratePart;
  }

  bindRetention(write: Retain): void {
    this.#held = write;
  }

  flushRetention(): void {
    this.#drainRaw();
  }

  #rawPart(id: string, messageID: string, part: Part): Part | undefined {
    if (part.kind !== "text" && part.kind !== "reasoning") return part;
    if (!part.stream && !part.pending) return part;
    const body = this.#text.rawPart(part.id, id, messageID);
    if (!body || body.kind !== part.kind) return;
    const { stream: _stream, pending: _pending, ...shell } = part;
    const source = part.source ?? body.source;
    return { ...shell, blocks: body.blocks, ...(source ? { source } : {}) };
  }

  rawPage(page: MessagePage) {
    return rawHeldPage(
      page,
      (messageID, part) => this.#rawPart(page.sessionID, messageID, part),
    );
  }

  /** A held seed is browser publication, not an append base. A live owner
   * projects its own parts here so a revisit cannot expose a held line early. */
  heldPreview(message: Message): Message {
    if (message.role !== "assistant" || isAssistantTerminal(message)) {
      return message;
    }
    return {
      ...message,
      parts: message.parts.map((part) => {
        if (part.kind !== "text" && part.kind !== "reasoning") return part;
        const live = this.part(message.sessionID, message.id, part.id);
        if (!live || live.kind !== part.kind) return part;
        const { stream: _stream, ...preview } = live;
        const source = part.source ?? preview.source;
        return { ...preview, ...(source ? { source } : {}) };
      }),
    };
  }

  #retain(id: string, op: TranscriptObservation, existing: boolean): void {
    if (!this.#held) return;
    if (op.op === "part.upsert" && this.#decoratePart) {
      op = { ...op, part: this.#decoratePart(op.part, op.messageID) };
    }
    const input = rawHeldContent(
      op,
      (messageID, part) => this.#rawPart(id, messageID, part),
    );
    if (input) this.#held(id, input, existing);
  }

  retain(id: string, op: TranscriptObservation): void {
    this.#acceptRemoval(id, op);
    this.#retain(id, op, true);
  }

  #acceptRemoval(id: string, op: TranscriptObservation): void {
    if (op.op === "part.remove") {
      this.partRemoved(id, op.messageID, op.partID);
    } else if (op.op === "message.remove") {
      this.replyRemoved(id, op.messageID);
    }
  }

  #settledPart = (id: string, op: ContentOp): void => {
    if (op.op === "part.upsert") this.#retain(id, op, true);
    this.#number(id, op);
  };

  #commitRaw(key: string, work: DirtyPart, discard = false): void {
    this.#dirty.delete(key);
    clearTimeout(work.timer);
    if (discard) return;
    const { partID, sessionID, messageID } = work;
    const part = this.#text.rawPart(partID, sessionID, messageID);
    if (part) {
      this.retain(sessionID, {
        op: "part.upsert",
        messageID,
        part,
        lastOutput: this.#text.outputTime(messageID),
      });
    }
  }

  #drainRaw(
    sessionID?: string,
    messageID?: string,
    partID?: string,
    discard = false,
  ): void {
    for (const [key, work] of this.#dirty) {
      if (
        sessionID !== undefined && work.sessionID !== sessionID ||
        messageID !== undefined && work.messageID !== messageID ||
        partID !== undefined && work.partID !== partID
      ) continue;
      this.#commitRaw(key, work, discard);
    }
  }

  #scheduleRaw(sessionID: string, messageID: string, partID: string): void {
    if (!this.#held) return;
    const key = JSON.stringify([sessionID, messageID, partID]);
    if (this.#dirty.has(key)) return;
    // Coalesce durable writes independently of browser interest or line breaks.
    const timer = setTimeout(() => {
      const work = this.#dirty.get(key);
      if (work) this.#commitRaw(key, work);
    }, 50);
    this.#dirty.set(key, { sessionID, messageID, partID, timer });
  }

  #number = (id: string, op: ContentOp): void => {
    if (op.op === "part.upsert" && this.#decoratePart) {
      op = { ...op, part: this.#decoratePart(op.part, op.messageID) };
    }
    this.replay.publish(id, op);
  };

  publish(id: string, op: TranscriptObservation, durable = true): void {
    this.#acceptRemoval(id, op);
    if (op.op === "session.error" && op.error) this.sessionEnded(id, "error");
    if (
      op.op === "message.upsert" && op.message.role === "assistant" &&
      isAssistantTerminal(op.message)
    ) {
      // A terminal body already certifies these parts. A terminal header alone
      // must publish the acquired part tails before the header changes state.
      this.#drainRaw(id, op.message.id);
      this.#text.complete(
        op.message.id,
        this.#settledPart,
        id,
        new Set(op.message.parts.map((part) => part.id)),
      );
    }
    if (durable) this.#retain(id, op, false);
    this.#number(id, op);
  }

  open(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    text: string,
  ): StreamingTextPart {
    this.#text.epoch(id, this.replay.clock(id).epoch);
    this.#text.upsert(id, messageID, { ...part, blocks: [] }, text);
    return this.part(id, messageID, part.id)!;
  }

  append(
    id: string,
    messageID: string,
    partID: string,
    delta: string,
  ): boolean {
    const acquired = this.#text.append(partID, delta, this.#number, {
      sessionID: id,
      messageID,
    });
    if (acquired && delta) this.#scheduleRaw(id, messageID, partID);
    return acquired;
  }

  partEnded(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    text: string,
  ): StreamingTextPart {
    this.#drainRaw(id, messageID, part.id, true);
    const shell = { ...part, blocks: [] };
    return this.#text.finishPart(id, messageID, shell, text) ??
      { ...shell, blocks: markdown(text) };
  }

  replyOpened(id: string, messageID: string): void {
    this.#text.beginReply(id, messageID);
  }

  replyEnded(id: string, messageID: string): void {
    this.#drainRaw(id, messageID);
    this.#text.complete(messageID, this.#settledPart, id);
  }

  sessionEnded(
    id: string,
    state: "idle" | "error" | "aborted" | "deleted",
  ): void {
    this.#drainRaw(id);
    this.#text.flushSession(id, this.#number);
    if (state === "deleted") this.#text.removeSession(id);
  }

  partRemoved(id: string, messageID: string, partID: string): void {
    this.#drainRaw(id, messageID, partID, true);
    this.#text.forgetPart(messageID, partID, id);
  }

  discardText(id: string, messageID: string, partID: string): void {
    this.#drainRaw(id, messageID, partID, true);
    if (this.#text.source(partID, id, messageID) !== undefined) {
      this.#text.remove(partID);
    }
  }

  replyRemoved(id: string, messageID: string): void {
    this.#drainRaw(id, messageID, undefined, true);
    this.#text.removeMessage(messageID, id);
  }

  observePart(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    checkpoint: () => TextCheckpoint,
    ended = false,
  ): StreamingTextPart {
    this.#text.epoch(id, this.replay.clock(id).epoch);
    const retained = this.part(id, messageID, part.id);
    if (ended) {
      const { text, source } = checkpoint();
      const settled = this.partEnded(
        id,
        messageID,
        source ? { ...part, source } : part,
        text,
      );
      if (retained && this.subscribed(id)) {
        this.#settledPart(id, { op: "part.upsert", messageID, part: settled });
      }
      return settled;
    }
    if (
      retained?.stream?.mode === "appendable" && !retained.stream.recovering
    ) {
      return retained;
    }
    const { text, source } = checkpoint();
    this.#text.upsert(
      id,
      messageID,
      { ...part, ...(source ? { source } : {}), blocks: [] },
      text,
      true,
    );
    return this.part(id, messageID, part.id)!;
  }

  replaceFullPoint(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    { text, source }: TextCheckpoint,
    releaseTail = true,
  ): StreamingTextPart {
    this.#text.epoch(id, this.replay.clock(id).epoch);
    this.#text.replaceFullPoint(
      id,
      messageID,
      { ...part, ...(source ? { source } : {}), blocks: [] },
      text,
      releaseTail,
    );
    return this.part(id, messageID, part.id)!;
  }

  part(
    id: string,
    messageID: string,
    partID: string,
  ): StreamingTextPart | undefined {
    return this.#text.snapshot(partID, id, messageID, true)?.part;
  }

  source(
    partID: string,
    id: string,
    messageID: string,
    checkpoint?: string,
  ): string | undefined {
    return this.#text.source(partID, id, messageID, checkpoint);
  }

  overlay(message: Message): Message {
    return this.#text.overlay(message, true);
  }

  replacement(id: string, sourceLength?: number) {
    return this.#text.replacement(id, sourceLength);
  }

  checkpoint(
    id: string,
    recovering?: (id: string, messageID: string, partID: string) => void,
  ): void {
    this.#drainRaw(id);
    if (!this.subscribed(id)) return;
    this.#text.epoch(id, this.replay.clock(id).epoch);
    this.#text.checkpoint(id, (sessionID, op) => {
      if (
        op.op === "part.upsert" &&
        (op.part.kind === "text" || op.part.kind === "reasoning") &&
        op.part.stream?.recovering
      ) recovering?.(sessionID, op.messageID, op.part.id);
      this.#number(sessionID, op);
    });
  }

  observeOutput(
    id: string,
    messageID: string,
    now?: number,
    end?: number,
    partID?: string,
  ): void {
    this.#text.observeOutput(id, messageID, now, end, partID);
  }

  outputTime(messageID: string): number | undefined {
    return this.#text.outputTime(messageID);
  }

  outputEnd(messageID: string): number | undefined {
    return this.#text.outputEnd(messageID);
  }

  subscribed(id: string): boolean {
    return this.#text.subscribed(id);
  }

  subscriptions(id: string, count: number): void {
    this.replay.subscribed(id, count > 0);
    this.#text.subscriptions(id, count);
    if (count) this.#text.epoch(id, this.replay.clock(id).epoch);
  }

  disconnect(): void {
    this.ownerLost();
    this.replay.disconnectWitnesses();
    this.#text.suspend();
  }

  ownerLost(): void {
    this.#drainRaw();
    this.#text.ownerLost(this.#number);
  }

  rebind(
    retained: (id: string, messageID: string, partID: string) => void,
  ): void {
    this.#text.rebind((id) => this.replay.clock(id).epoch, retained);
  }

  resetClock(id?: string): void {
    this.replay.reset(id);
  }

  invalidate(id?: string) {
    if (id === undefined) this.ownerLost();
    return this.replay.invalidate(id);
  }

  release(id?: string): void {
    this.#drainRaw(id, undefined, undefined, true);
    if (id === undefined) this.#text.reset();
    else this.#text.removeSession(id);
  }

  stop(): void {
    this.ownerLost();
    this.replay.clearSubscriptions();
    this.#text.stop();
  }
}
