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

type Emit = (id: string, event: ContentOp, clock?: ContentClock) => void;

/** The producer's source, published view and numbered replay share a lifetime. */
export class TranscriptPublication implements TranscriptIngress {
  readonly replay: ContentReplay;
  #text = new StreamBuffers();
  #emit?: Emit;
  #decoratePart?: (part: Part, messageID: string) => Part;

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

  #number = (id: string, op: ContentOp): void => {
    if (op.op === "part.upsert" && this.#decoratePart) {
      op = { ...op, part: this.#decoratePart(op.part, op.messageID) };
    }
    this.replay.publish(id, op);
  };

  publish(id: string, op: TranscriptObservation): void {
    if (op.op === "session.error" && op.error) this.sessionEnded(id, "error");
    if (
      op.op === "message.upsert" && op.message.role === "assistant" &&
      isAssistantTerminal(op.message)
    ) {
      // A terminal body already certifies these parts. A terminal header alone
      // must publish the acquired part tails before the header changes state.
      this.#text.complete(
        op.message.id,
        this.#number,
        id,
        new Set(op.message.parts.map((part) => part.id)),
      );
    }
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
    return this.#text.append(partID, delta, this.#number, {
      sessionID: id,
      messageID,
    });
  }

  partEnded(
    id: string,
    messageID: string,
    part: TextPartIdentity,
    text: string,
  ): StreamingTextPart {
    const shell = { ...part, blocks: [] };
    return this.#text.finishPart(id, messageID, shell, text) ??
      { ...shell, blocks: markdown(text) };
  }

  replyOpened(id: string, messageID: string): void {
    this.#text.beginReply(id, messageID);
  }

  replyEnded(id: string, messageID: string): void {
    this.#text.complete(messageID, this.#number, id);
  }

  sessionEnded(
    id: string,
    state: "idle" | "error" | "aborted" | "deleted",
  ): void {
    this.#text.flushSession(id, this.#number);
    if (state === "deleted") this.#text.removeSession(id);
  }

  partRemoved(id: string, messageID: string, partID: string): void {
    this.#text.forgetPart(messageID, partID, id);
  }

  discardText(id: string, messageID: string, partID: string): void {
    if (this.#text.source(partID, id, messageID) !== undefined) {
      this.#text.remove(partID);
    }
  }

  replyRemoved(id: string, messageID: string): void {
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
        this.#number(id, { op: "part.upsert", messageID, part: settled });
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
    this.#text.suspend();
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
    return this.replay.invalidate(id);
  }

  release(id?: string): void {
    if (id === undefined) this.#text.reset();
    else this.#text.removeSession(id);
  }

  stop(): void {
    this.#text.stop();
  }
}
