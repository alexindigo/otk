// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import type { ContentOp, Message, Part, PendingMarkdown } from "@otk/protocol";
import { StreamingMarkdown } from "./stream.ts";

type StreamingPart = Extract<Part, { kind: "text" | "reasoning" }>;
type Emit = (sessionID: string, event: ContentOp) => void;
interface ActivePart {
  stream: StreamingMarkdown;
  lineBatch: StreamingMarkdown;
  shell: StreamingPart;
  sessionID: string;
  messageID: string;
  version: number;
  published: number;
  generation: number;
  lastChunk: number;
  recovering: boolean;
  trustedLength: number;
  replacement: boolean;
  released: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** A live batch stops before the unterminated line, including a split CR. */
function publishLines(active: ActivePart, releaseTail = false): boolean {
  const raw = active.recovering
    ? active.stream.text.slice(0, active.trustedLength)
    : active.stream.text;
  const from = active.lineBatch.text.length;
  const lf = raw.lastIndexOf("\n");
  const cr = raw.length > 1 ? raw.lastIndexOf("\r", raw.length - 2) : -1;
  const end = releaseTail || active.shell.kind !== "text"
    ? raw.length
    : Math.max(lf, cr) + 1;
  if (end > from) {
    active.lineBatch.append(raw.slice(from, end));
    active.released = releaseTail;
    return true;
  }
  if (!releaseTail || active.released) return false;
  const changed = pendingMarkdown(active) !== undefined;
  active.released = true;
  return changed;
}

function pendingMarkdown(active: ActivePart): PendingMarkdown | undefined {
  if (active.released) return;
  const { settled, pending } = active.lineBatch.splitSettled(true);
  if (pending) return { from: settled.length, text: pending };
}

/** Owns authoritative unfinished text independently of its current viewers. */
export class StreamBuffers {
  #parts = new Map<string, ActivePart>();
  #subscriptions = new Map<string, number>();
  #version = 0;
  #generation = 0;
  #epochs = new Map<string, string>();
  /** Replacement-only HTTP authority shares the event owner's generation clock. */
  replacement(
    sessionID: string,
    sourceLength?: number,
  ): import("@otk/protocol").StreamStamp {
    let epoch = this.#epochs.get(sessionID);
    if (!epoch) this.#epochs.set(sessionID, epoch = randomID());
    return {
      epoch,
      generation: ++this.#generation,
      version: ++this.#version,
      mode: "replace",
      ...(sourceLength === undefined ? {} : { sourceLength }),
    };
  }
  epoch(sessionID: string, epoch: string): void {
    if (this.#epochs.get(sessionID) === epoch) return;
    this.#epochs.set(sessionID, epoch);
    for (const part of this.#parts.values()) {
      if (part.sessionID !== sessionID) continue;
      part.generation = ++this.#generation;
      part.published = 0;
    }
  }
  #stamp(
    active: ActivePart,
    live = false,
  ): import("@otk/protocol").StreamStamp {
    let epoch = this.#epochs.get(active.sessionID);
    if (!epoch) this.#epochs.set(active.sessionID, epoch = randomID());
    return {
      epoch,
      generation: active.generation,
      version: active.version,
      mode: active.replacement ? "replace" : "appendable",
      sourceLength: (live ? active.lineBatch : active.stream).text.length,
      ...(active.recovering ? { recovering: true } : {}),
    };
  }
  #replies = new Map<
    string,
    { sessionID: string; observed?: number; ends: Map<string, number> }
  >();

  beginReply(sessionID: string, messageID: string): void {
    if (!this.#replies.has(messageID)) {
      this.#replies.set(messageID, { sessionID, ends: new Map() });
    }
  }
  observeOutput(
    sessionID: string,
    messageID: string,
    now: number = Date.now(),
    end?: number,
    partID?: string,
  ): number | undefined {
    const reply = this.#replies.get(messageID);
    if (!reply || reply.sessionID !== sessionID) return;
    reply.observed = now;
    if (end !== undefined && partID !== undefined) reply.ends.set(partID, end);
    return now;
  }
  outputTime(messageID: string): number | undefined {
    return this.#replies.get(messageID)?.observed;
  }
  outputEnd(messageID: string): number | undefined {
    let end: number | undefined;
    for (const value of this.#replies.get(messageID)?.ends.values() || []) {
      end = Math.max(end || 0, value);
    }
    return end;
  }
  forgetPart(messageID: string, partID: string, sessionID?: string): void {
    const part = this.#parts.get(partID);
    if (
      !sessionID ||
      part?.sessionID === sessionID && part.messageID === messageID
    ) this.remove(partID);
    const reply = this.#replies.get(messageID);
    if (!sessionID || reply?.sessionID === sessionID) {
      reply?.ends.delete(partID);
    }
  }

  get size(): number {
    return this.#parts.size;
  }
  subscribed(sessionID: string): boolean {
    return this.#subscriptions.has(sessionID);
  }
  subscriptions(sessionID: string, count: number): void {
    if (count > 0) this.#subscriptions.set(sessionID, count);
    else {
      this.#subscriptions.delete(sessionID);
      for (const part of this.#parts.values()) {
        if (part.sessionID !== sessionID) continue;
        clearTimeout(part.timer);
        part.timer = undefined;
      }
    }
  }
  upsert(
    sessionID: string,
    messageID: string,
    part: StreamingPart,
    text: string,
    replacement = false,
  ): void {
    this.#upsert(
      sessionID,
      messageID,
      part,
      text,
      replacement ? "replace" : "appendable",
    );
  }
  /** Install a complete acquired point without granting append authority. */
  replaceFullPoint(
    sessionID: string,
    messageID: string,
    part: StreamingPart,
    text: string,
    releaseTail = true,
  ): void {
    this.#upsert(
      sessionID,
      messageID,
      part,
      text,
      releaseTail ? "full-point" : "replace",
    );
  }
  #upsert(
    sessionID: string,
    messageID: string,
    part: StreamingPart,
    text: string,
    mode: "appendable" | "replace" | "full-point",
  ): void {
    const now = Date.now();
    const replacement = mode !== "appendable";
    const fullPoint = mode === "full-point";
    if (!replacement) {
      this.beginReply(sessionID, messageID);
      this.observeOutput(sessionID, messageID, now);
    }
    let active = this.#parts.get(part.id);
    if (
      active &&
      (active.sessionID !== sessionID || active.messageID !== messageID)
    ) {
      this.remove(part.id);
      active = undefined;
    }
    const { pending: _pending, ...fields } = part;
    const shell = { ...fields, blocks: [] };
    if (active) {
      if (
        replacement && (!active.replacement && !active.recovering ||
          text.length < active.trustedLength)
      ) return;
      if (
        replacement && !active.recovering && text === active.stream.text &&
        (!fullPoint || (active.released && active.lineBatch.text === text))
      ) {
        active.shell = shell;
        return;
      }
      if (!active.recovering || text.length >= active.trustedLength) {
        active.stream.replace(text);
        if (!text.startsWith(active.lineBatch.text)) {
          active.lineBatch.replace("");
          active.released = false;
        }
        active.recovering = false;
        active.replacement = replacement;
        active.trustedLength = text.length;
      }
      active.shell = shell;
      publishLines(active, fullPoint);
      active.version = ++this.#version;
      active.generation = ++this.#generation;
      active.published = active.version;
      if (!replacement) active.lastChunk = now;
    } else {
      const next = {
        stream: new StreamingMarkdown(text),
        lineBatch: new StreamingMarkdown(),
        shell,
        sessionID,
        messageID,
        version: ++this.#version,
        published: this.#version,
        generation: ++this.#generation,
        lastChunk: replacement ? 0 : now,
        recovering: false,
        trustedLength: text.length,
        replacement,
        released: false,
      };
      publishLines(next, fullPoint);
      this.#parts.set(part.id, next);
    }
  }
  append(
    partID: string,
    delta: string,
    emit: Emit,
    owner?: { sessionID: string; messageID: string },
  ): boolean {
    const part = this.#parts.get(partID);
    if (
      !part || part.replacement || owner &&
        (owner.sessionID !== part.sessionID ||
          owner.messageID !== part.messageID)
    ) return false;
    part.stream.append(delta);
    if (!part.recovering) part.trustedLength = part.stream.text.length;
    part.version = ++this.#version;
    part.lastChunk = Date.now();
    this.observeOutput(part.sessionID, part.messageID, part.lastChunk);
    if (
      this.subscribed(part.sessionID) && part.timer === undefined &&
      (part.shell.kind !== "text" || /[\r\n]/.test(delta) ||
        part.stream.text[part.stream.text.length - delta.length - 1] === "\r")
    ) {
      part.timer = setTimeout(() => {
        part.timer = undefined;
        part.lastChunk = Date.now();
        this.observeOutput(part.sessionID, part.messageID, part.lastChunk);
        this.#publish(part, emit);
      }, 50);
    }
    return true;
  }
  #publish(active: ActivePart, emit: Emit, final = false): void {
    if (!publishLines(active, final)) return;
    const baseVersion = active.published;
    // A terminal edge can publish more of the same received source revision.
    // The reducer fences publication revisions, not token-arrival revisions.
    active.version = ++this.#version;
    active.published = active.version;
    if (active.replacement) {
      emit(active.sessionID, {
        op: "part.upsert",
        messageID: active.messageID,
        part: this.snapshot(
          active.shell.id,
          active.sessionID,
          active.messageID,
          true,
        )!.part,
        lastOutput: this.outputTime(active.messageID),
      });
      return;
    }
    const pending = pendingMarkdown(active);
    emit(active.sessionID, {
      op: "part.blocks",
      messageID: active.messageID,
      partID: active.shell.id,
      ...active.lineBatch.flush(),
      ...(pending ? { pending } : {}),
      stream: this.#stamp(active, true),
      baseVersion,
      lastOutput: active.lastChunk,
    });
  }
  /** An idle/abort/error edge publishes the tail before its status changes. */
  flushSession(sessionID: string, emit: Emit): void {
    for (const active of this.#parts.values()) {
      if (active.sessionID !== sessionID) continue;
      this.#settle(active, emit);
    }
  }
  ownerLost(emit: Emit): void {
    for (const active of this.#parts.values()) this.#settle(active, emit);
  }
  #settle(active: ActivePart, emit: Emit): void {
    clearTimeout(active.timer);
    active.timer = undefined;
    if (this.subscribed(active.sessionID)) this.#publish(active, emit, true);
    else publishLines(active, true);
  }
  finishPart(
    sessionID: string,
    messageID: string,
    part: StreamingPart,
    text: string,
  ): StreamingPart | undefined {
    const active = this.#parts.get(part.id);
    if (
      !active || active.sessionID !== sessionID ||
      active.messageID !== messageID
    ) return;
    active.stream.replace(text);
    const { stream: _stream, pending: _pending, ...shell } = part;
    const finished = { ...shell, blocks: active.stream.finish().blocks };
    this.remove(part.id);
    return finished;
  }
  complete(
    messageID: string,
    emit: Emit,
    sessionID?: string,
    replaced?: ReadonlySet<string>,
  ): void {
    for (const active of this.#parts.values()) {
      if (
        active.messageID !== messageID ||
        sessionID && active.sessionID !== sessionID
      ) continue;
      if (active.recovering || replaced?.has(active.shell.id)) {
        // A terminal header cannot certify bytes missed during the outage.
        // The recovery owner joins the complete native point checkpoint.
        if (
          active.recovering && !replaced?.has(active.shell.id) &&
          this.subscribed(active.sessionID)
        ) this.#publish(active, emit, true);
        this.remove(active.shell.id);
        continue;
      }
      if (!this.subscribed(active.sessionID)) {
        this.remove(active.shell.id);
        continue;
      }
      const event: ContentOp = {
        op: "part.upsert",
        messageID,
        part: this.finishPart(
          active.sessionID,
          messageID,
          active.shell,
          active.stream.text,
        )!,
        lastOutput: this.outputTime(messageID),
      };
      emit(active.sessionID, event);
    }
    if (!sessionID || this.#replies.get(messageID)?.sessionID === sessionID) {
      this.#replies.delete(messageID);
    }
  }
  snapshot(
    partID: string,
    sessionID?: string,
    messageID?: string,
    live = false,
  ): { part: StreamingPart; lastChunk: number } | undefined {
    const active = this.#parts.get(partID);
    if (
      active &&
      ((sessionID !== undefined && active.sessionID !== sessionID) ||
        (messageID !== undefined && active.messageID !== messageID))
    ) return;
    const pending = live && active ? pendingMarkdown(active) : undefined;
    return active
      ? {
        part: {
          ...active.shell,
          blocks: (live ? active.lineBatch : active.stream).snapshot().blocks,
          ...(pending ? { pending } : {}),
          stream: this.#stamp(active, live),
        },
        lastChunk: active.lastChunk,
      }
      : undefined;
  }
  /** Durable bodies settle the trusted native prefix, not the browser base. */
  rawPart(
    partID: string,
    sessionID: string,
    messageID: string,
  ): StreamingPart | undefined {
    const active = this.#parts.get(partID);
    if (active?.sessionID !== sessionID || active.messageID !== messageID) {
      return;
    }
    const { stream: _stream, pending: _pending, ...shell } = active.shell;
    const trusted = active.trustedLength === active.stream.text.length
      ? active.stream
      : new StreamingMarkdown(
        active.stream.text.slice(0, active.trustedLength),
      );
    return { ...shell, blocks: trusted.finish().blocks };
  }
  /** Exact acquired append source, scoped to its owning native identities. */
  source(
    partID: string,
    sessionID: string,
    messageID: string,
    checkpoint?: string,
  ): string | undefined {
    const active = this.#parts.get(partID);
    if (active?.sessionID !== sessionID || active.messageID !== messageID) {
      return;
    }
    if (!active.recovering || checkpoint === undefined) {
      return active.stream.text;
    }
    return checkpoint.length > active.trustedLength
      ? checkpoint
      : active.stream.text.slice(0, active.trustedLength);
  }
  replay(sessionID: string, emit: Emit): void {
    this.checkpoint(sessionID, emit);
  }
  /** One synchronous source/publication checkpoint shared by every viewer. */
  checkpoint(sessionID: string, emit: Emit): void {
    for (const [id, active] of this.#parts) {
      if (active.sessionID === sessionID) {
        clearTimeout(active.timer);
        active.timer = undefined;
        publishLines(active);
        active.lineBatch.flush();
        active.published = active.version;
        emit(sessionID, {
          op: "part.upsert",
          messageID: active.messageID,
          part: this.snapshot(id, sessionID, active.messageID, true)!.part,
          lastOutput: this.outputTime(active.messageID),
        });
      }
    }
  }
  overlay(message: Message, live = false): Message {
    if (message.role !== "assistant") return message;
    if (message.time.completed !== undefined || message.terminal) {
      return message;
    }
    const parts = [...message.parts];
    for (const [id, active] of this.#parts) {
      if (
        active.sessionID !== message.sessionID ||
        active.messageID !== message.id
      ) continue;
      const index = parts.findIndex((part) => part.id === id);
      const part =
        this.snapshot(id, active.sessionID, active.messageID, live)!.part;
      if (index < 0) parts.push(part);
      else parts[index] = part;
    }
    const reply = this.#replies.get(message.id);
    return {
      ...message,
      parts,
      time: {
        ...message.time,
        ...(reply?.sessionID === message.sessionID &&
            reply.observed !== undefined
          ? { lastOutput: reply.observed }
          : {}),
      },
    };
  }
  removeMessage(messageID: string, sessionID?: string): void {
    if (!sessionID || this.#replies.get(messageID)?.sessionID === sessionID) {
      this.#replies.delete(messageID);
    }
    for (const [id, active] of this.#parts) {
      if (
        active.messageID === messageID &&
        (!sessionID || active.sessionID === sessionID)
      ) this.remove(id);
    }
  }
  remove(partID: string): void {
    const part = this.#parts.get(partID);
    if (part?.timer !== undefined) clearTimeout(part.timer);
    this.#parts.delete(partID);
  }
  removeSession(sessionID: string): void {
    this.#epochs.delete(sessionID);
    for (const [id, reply] of this.#replies) {
      if (reply.sessionID === sessionID) this.#replies.delete(id);
    }
    for (const [id, part] of this.#parts) {
      if (part.sessionID === sessionID) this.remove(id);
    }
  }
  /** Transport retirement stops publication, not the last-good native source. */
  suspend(): void {
    for (const active of this.#parts.values()) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
  }
  rebind(
    epoch: (sessionID: string) => string,
    retained?: (sessionID: string, messageID: string, partID: string) => void,
  ): void {
    for (
      const sessionID of new Set(
        [...this.#parts.values()].map((part) => part.sessionID),
      )
    ) {
      this.epoch(sessionID, epoch(sessionID));
    }
    for (const active of this.#parts.values()) {
      active.recovering = true;
      retained?.(active.sessionID, active.messageID, active.shell.id);
    }
  }
  reset(): void {
    this.#epochs.clear();
    this.#replies.clear();
    for (const id of this.#parts.keys()) this.remove(id);
  }
  stop(): void {
    this.reset();
    this.#subscriptions.clear();
  }
}
