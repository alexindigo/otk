// SPDX-License-Identifier: LGPL-3.0-only
import {
  compareMessages,
  type ContentOp,
  isAssistantTerminal,
  type Message,
  MESSAGE_WINDOW_SIZE,
  type MessagePage,
  reduceMessage,
} from "@otk/protocol";
import type { HeldTranscriptKey, HeldTranscripts } from "@otk/store";
import type { HeldRepair } from "@otk/harness";

/** Compose the protocol codec with the sidecar's one durable window owner. */
export class HeldTranscriptWindow {
  constructor(readonly store: HeldTranscripts) {}

  get directory() {
    return this.store.directory;
  }

  messages(key: HeldTranscriptKey): Message[] {
    return this.store.read(key).map(({ body }) => JSON.parse(body) as Message);
  }

  save(
    key: HeldTranscriptKey,
    messages: Message[],
    generation = this.directory.generation(key),
  ): void {
    if (generation === undefined) return;
    const pending = new Set(
      messages.flatMap((record) =>
        record.role === "assistant" && !isAssistantTerminal(record) &&
          record.replyTo
          ? [record.replyTo]
          : []
      ),
    );
    this.store.replace(
      key,
      messages.sort(compareMessages).map((record) => ({
        id: record.id,
        body: JSON.stringify(record),
        inProgress:
          (record.role === "assistant" && !isAssistantTerminal(record)) ||
          pending.has(record.id) || (record.role !== "user" &&
            !!record.replyTo && pending.has(record.replyTo)),
      })),
      MESSAGE_WINDOW_SIZE,
      generation,
    );
  }

  newest(key: HeldTranscriptKey, page: MessagePage, generation: number): void {
    const first = page.items[0];
    const ids = new Set(page.items.map(({ id }) => id));
    const older = page.older === null
      ? []
      : this.messages(key).filter((row) =>
        !ids.has(row.id) && (!first || compareMessages(row, first) < 0)
      );
    this.save(key, [...older, ...page.items], generation);
  }

  content(key: HeldTranscriptKey, op: ContentOp, existing = false): void {
    // Native adapters deliver the cut via heldRepair before they acquire the
    // optional revert detail. Do not reapply the cut to that trimmed window.
    if (
      op.op !== "message.upsert" && op.op !== "message.remove" &&
      op.op !== "message.clock" && op.op !== "part.upsert" &&
      op.op !== "part.remove" && op.op !== "part.blocks" &&
      op.op !== "task.progress"
    ) return;
    const id = op.op === "message.upsert" ? op.message.id : op.messageID;
    const messages = this.messages(key);
    const at = messages.findIndex((row) => row.id === id);
    if (at < 0 && existing) return;
    const previous = messages[at];
    let next: Message | undefined;
    try {
      next = reduceMessage(previous, op);
    } catch (error) {
      // Without the exact stream base the delta cannot be spliced. The live
      // client retains its own recovery path; the held row is not current.
      if (
        op.op !== "part.blocks" || !(error instanceof Error) ||
        error.message !== "stream-gap"
      ) throw error;
    }
    if (next === previous) return;
    if (at < 0 && next) messages.push(next);
    else if (at >= 0 && next) messages[at] = next;
    else if (at >= 0) messages.splice(at, 1);
    this.save(key, messages);
  }

  invalidate(key: HeldTranscriptKey, target: HeldRepair): void {
    const messages = this.messages(key);
    if (!messages.length) return;
    let remaining: Message[];
    if (target.kind === "message") {
      remaining = messages.filter(({ id }) => id !== target.messageID);
    } else if (target.kind === "compaction") {
      remaining = messages.filter(({ parts }) =>
        !parts.some((part) =>
          part.kind === "external" &&
          part.activity?.category === "compaction" &&
          part.activity.state?.facts?.active
        )
      );
    } else {
      const at = messages.findIndex(({ id }) => id === target.boundaryID);
      remaining = at < 0 ? [] : messages.slice(0, at);
    }
    if (remaining.length !== messages.length) this.save(key, remaining);
  }
}
