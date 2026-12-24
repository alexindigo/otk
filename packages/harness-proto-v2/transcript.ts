// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterEvent,
  MessageFact,
  MessageID,
  PartFact,
  PartID,
  SessionID,
  WatchID,
} from "@otk/adapter";
import { parseJsonRecord } from "@otk/json";
import {
  fault,
  id,
  type NativeEvent,
  nextPage,
  number,
  responseRows,
  type Row,
  rows,
  text,
} from "./http.ts";

interface Cell {
  readonly fact: PartFact;
  readonly final: boolean;
  readonly observedText?: string;
}
interface Message {
  readonly fact: MessageFact;
  readonly parts: Map<PartID, Cell>;
}
type Emit = (event: AdapterEvent) => void;
type ToolPart = Extract<PartFact, { readonly kind: "tool" }>;

function slot(
  message: MessageID,
  type: string,
  ordinal: string | number,
): PartID {
  return `${message}:${type}:${ordinal}` as PartID;
}

function toolStatus(value: unknown): ToolPart["status"] {
  switch (value) {
    case "running":
    case "completed":
    case "cancelled":
      return value;
    case "error":
      return "failed";
    default:
      return "pending";
  }
}

export function toolResult(data: Row, status: ToolPart["status"]) {
  const metadata = parseJsonRecord(data.metadata);
  const exitCode = number(
    metadata.exitCode ?? metadata.exit_code ?? metadata.exit,
  );
  const output = rows(data.content).flatMap((item) =>
    typeof item.text === "string" ? [item.text] : []
  ).join("\n");
  // v3 tool parts carry no exit code: a non-zero exit fails the tool and
  // the code is reported in its error text.
  return {
    output,
    status: exitCode ? "failed" as const : status,
    error: exitCode ? `exit code ${exitCode}` : undefined,
  };
}

function assistantCell(
  content: Row,
  message: MessageID,
  ordinal: number,
  completed: boolean,
): Cell {
  const kind = id(content.type);
  const partID = slot(message, kind, text(content.id) ?? ordinal);
  if (kind === "text" || kind === "reasoning") {
    const value = text(content.text) ?? "";
    return { fact: { id: partID, kind, text: value }, final: completed };
  }
  if (kind === "tool") {
    const state = parseJsonRecord(content.state);
    const result = toolResult(state, toolStatus(state.status));
    return {
      fact: {
        id: partID,
        kind,
        name: text(content.name) ?? "tool",
        callID: text(content.id),
        input: state.input,
        ...result,
      },
      final: result.status === "completed" || result.status === "failed" ||
        result.status === "cancelled",
    };
  }
  return {
    fact: { id: partID, kind: "unknown", nativeKind: kind },
    final: true,
  };
}

function materialize(message: Message): MessageFact {
  return {
    ...message.fact,
    parts: [...message.parts.values()].map(({ fact }) => fact),
  };
}

function fromNative(row: Row): Message {
  const messageID = id(row.id) as MessageID;
  const kind = id(row.type);
  const time = parseJsonRecord(row.time);
  const createdAt = number(time.created);
  const fact: MessageFact = {
    id: messageID,
    role: kind,
    order: createdAt ?? 0,
    createdAt,
    parts: [],
  };
  const parts = new Map<PartID, Cell>();
  const ordinals = new Map<string, number>();
  for (const item of rows(row.content)) {
    const type = id(item.type);
    const ordinal = ordinals.get(type) ?? 0;
    ordinals.set(type, ordinal + 1);
    const cell = assistantCell(
      item,
      messageID,
      ordinal,
      time.completed !== undefined,
    );
    parts.set(cell.fact.id, cell);
  }
  const displayText = text(row.text);
  if (displayText !== undefined) {
    const partID = slot(messageID, "text", 0);
    parts.set(partID, {
      fact: { id: partID, kind: "text", text: displayText },
      final: true,
    });
  }
  for (const [ordinal, file] of rows(row.files).entries()) {
    const mime = text(file.mime);
    const bytes = text(file.data);
    const uri = text(file.uri) ??
      (bytes !== undefined && mime
        ? `data:${mime};base64,${bytes}`
        : undefined);
    if (!uri) continue;
    const partID = slot(messageID, "file", ordinal);
    parts.set(partID, {
      fact: { id: partID, kind: "file", uri, name: text(file.name), mime },
      final: true,
    });
  }
  return { fact, parts };
}

function transcriptRows(value: Row): Row[] {
  // Native idle rows record execution outcomes already carried by turn.ended.
  return responseRows(value).filter((row) => row.type !== "idle");
}

export function coldMessages(value: Row): MessageFact[] {
  return transcriptRows(value).map(fromNative).map(materialize).reverse();
}

function chooseCell(cold: Cell | undefined, live: Cell): Cell {
  if (live.final || !cold) return live;
  if (cold.final) return cold;
  if (
    (cold.fact.kind === "text" || cold.fact.kind === "reasoning") &&
    live.fact.kind === cold.fact.kind
  ) {
    if (live.fact.text.startsWith(cold.fact.text)) return live;
    if (cold.fact.text.startsWith(live.fact.text)) {
      return { ...cold, observedText: live.observedText };
    }
    throw fault("conflict", "live-and-cold-text-prefixes-disagree");
  }
  return live;
}

function orderMessages(messages: Iterable<Message>): MessageFact[] {
  return [...messages].sort((left, right) =>
    (left.fact.createdAt ?? 0) - (right.fact.createdAt ?? 0)
  ).map(materialize);
}

interface PendingWatch {
  readonly id: WatchID;
  readonly historyGeneration: number;
}

export const watchLimit = 50;

export class Transcript {
  #messages = new Map<MessageID, Message>();
  #revisions = new Map<PartID, number>();
  #watchID?: WatchID;
  #pending?: PendingWatch;
  #buffered: NativeEvent[] = [];
  historyGeneration = 0;
  historyRevision = crypto.randomUUID();

  constructor(readonly sessionID: SessionID, readonly emit: Emit) {}

  get watchID(): WatchID | undefined {
    return this.#pending?.id ?? this.#watchID;
  }

  begin(watchID: WatchID): PendingWatch {
    this.#watchID = undefined;
    return this.#pending = {
      id: watchID,
      historyGeneration: this.historyGeneration,
    };
  }

  cancel(watchID: WatchID) {
    if (this.#pending?.id === watchID) {
      this.#pending = undefined;
      this.#drain();
    }
    if (this.#watchID === watchID) this.#watchID = undefined;
  }

  invalidate(reason: string, historyChanged: boolean) {
    if (historyChanged) this.historyRevision = crypto.randomUUID();
    this.historyGeneration++;
    this.#pending = undefined;
    this.#buffered = [];
    this.#messages.clear();
    this.emit({
      type: "transcript.invalid",
      sessionID: this.sessionID,
      reason,
      historyRevision: this.historyRevision,
    });
  }

  #drain() {
    const frames = this.#buffered;
    this.#buffered = [];
    const generation = this.historyGeneration;
    for (const frame of frames) {
      try {
        this.#apply(frame);
      } catch {
        this.invalidate("invalid-native-event", false);
      }
      if (generation !== this.historyGeneration) break;
    }
  }

  install(watch: PendingWatch, snapshot: Row) {
    if (
      this.#pending !== watch ||
      watch.historyGeneration !== this.historyGeneration
    ) {
      throw fault("aborted", "watch-superseded");
    }
    this.#pending = undefined;
    this.#drain();
    if (watch.historyGeneration !== this.historyGeneration) {
      throw fault("aborted", "watch-invalidated");
    }
    const merged = new Map(
      transcriptRows(snapshot).reverse().map((row) => {
        const message = fromNative(row);
        return [message.fact.id, message] as const;
      }),
    );
    for (const [messageID, live] of this.#messages) {
      const cold = merged.get(messageID);
      if (!cold) {
        merged.set(messageID, live);
        continue;
      }
      for (const [partID, cell] of live.parts) {
        cold.parts.set(partID, chooseCell(cold.parts.get(partID), cell));
      }
    }
    this.#messages = merged;
    this.#revisions.clear();
    this.#watchID = watch.id;
    const olderCursor = nextPage(snapshot, watchLimit);
    const reconciled = [...merged.values()].some((message) =>
      [...message.parts.values()].some((part) =>
        !part.final && part.observedText === undefined &&
        (part.fact.kind === "text" || part.fact.kind === "reasoning")
      )
    );
    this.emit({
      type: "transcript.reset",
      sessionID: this.sessionID,
      watchID: watch.id,
      messages: orderMessages(merged.values()),
      coverage: olderCursor ? "tail" : "complete",
      olderCursor,
      consistency: reconciled ? "reconcile" : "cut",
      historyRevision: this.historyRevision,
    });
  }

  accept(frame: NativeEvent) {
    if (this.#pending) this.#buffered.push(frame);
    else this.#apply(frame);
  }

  #publish(event: AdapterEvent) {
    if (this.#watchID) this.emit(event);
  }

  #message(messageID: MessageID, createdAt?: number): Message {
    const existing = this.#messages.get(messageID);
    if (existing) return existing;
    const fact: MessageFact = {
      id: messageID,
      role: "assistant",
      order: createdAt ?? 0,
      createdAt,
      parts: [],
    };
    const message = { fact, parts: new Map<PartID, Cell>() };
    this.#messages.set(messageID, message);
    this.#publish({
      type: "message.upsert",
      mode: "metadata",
      sessionID: this.sessionID,
      message: fact,
    });
    return message;
  }

  #set(message: Message, cell: Cell) {
    const { fact: part, final } = cell;
    message.parts.set(part.id, cell);
    if (!this.#watchID) return;
    const revision = (this.#revisions.get(part.id) ?? 0) + 1;
    this.#revisions.set(part.id, revision);
    const common = {
      sessionID: this.sessionID,
      messageID: message.fact.id,
      part,
      revision,
    };
    this.#publish(
      final
        ? { type: "part.final", ...common, partID: part.id }
        : { type: "part.upsert", ...common },
    );
  }

  #text(message: Message, frame: NativeEvent, kind: "reasoning" | "text") {
    const partID = slot(message.fact.id, kind, number(frame.data.ordinal) ?? 0);
    const before = message.parts.get(partID);
    if (frame.type.endsWith(".ended")) {
      this.#set(message, {
        fact: { id: partID, kind, text: text(frame.data.text) ?? "" },
        final: true,
      });
      return;
    }
    if (before?.final) return;
    if (frame.type.endsWith(".started")) {
      if (!before) {
        this.#set(message, {
          fact: { id: partID, kind, text: "" },
          final: false,
          observedText: "",
        });
      } else if (before.observedText === undefined) {
        message.parts.set(partID, { ...before, observedText: "" });
      }
      return;
    }
    const fragment = text(frame.data.delta);
    if (!fragment || before?.fact.kind !== kind) return;
    if (before.observedText === undefined) {
      // Without the start of the native stream, the delta may already be
      // included in the snapshot. Reconcile rather than guessing its offset.
      this.invalidate("gap", false);
      return;
    }
    const prefix = before.fact.text;
    const observedText = before.observedText + fragment;
    // A snapshot can precede or follow delivery of the same fragments over
    // SSE. Only append the suffix beyond the prefix already published.
    if (prefix.startsWith(observedText)) {
      message.parts.set(partID, { ...before, observedText });
      return;
    }
    if (!observedText.startsWith(prefix)) {
      this.invalidate("gap", false);
      return;
    }
    message.parts.set(partID, {
      fact: { id: partID, kind, text: observedText },
      final: false,
      observedText,
    });
    if (!this.#watchID) return;
    const baseRevision = this.#revisions.get(partID) ?? 0;
    const revision = baseRevision + 1;
    this.#revisions.set(partID, revision);
    this.#publish({
      type: "part.delta",
      sessionID: this.sessionID,
      messageID: message.fact.id,
      partID,
      field: kind,
      baseRevision,
      revision,
      offset: prefix.length,
      text: observedText.slice(prefix.length),
    });
  }

  #tool(message: Message, frame: NativeEvent) {
    const partID = slot(message.fact.id, "tool", id(frame.data.id));
    const existing = message.parts.get(partID);
    const old = existing?.fact.kind === "tool" ? existing.fact : undefined;
    if (existing?.final) return;
    let fact: ToolPart = old ??
      {
        id: partID,
        kind: "tool",
        name: text(frame.data.name) ?? "tool",
        callID: text(frame.data.id),
        status: "pending",
      };
    if (frame.type === "session.tool.called") {
      fact = { ...fact, status: "running", input: frame.data.input };
    } else if (
      frame.type === "session.tool.success" ||
      frame.type === "session.tool.failed"
    ) {
      fact = {
        ...fact,
        ...toolResult(
          frame.data,
          frame.type.endsWith(".failed") ? "failed" : "completed",
        ),
      };
    } else if (frame.type !== "session.tool.input.started") return;
    this.#set(message, {
      fact,
      final: fact.status === "completed" || fact.status === "failed",
    });
  }

  #apply(frame: NativeEvent) {
    if (frame.type === "session.inbox.enqueued" && frame.data.inboxID) {
      const item = parseJsonRecord(frame.data.item);
      const input = parseJsonRecord(item.payload);
      if (item.type !== "user" || typeof input.text !== "string") return;
      const message = fromNative({
        id: frame.data.inboxID,
        type: "user",
        text: input.text,
        files: input.files,
        time: { created: frame.created },
      });
      this.#messages.set(message.fact.id, message);
      this.#publish({
        type: "message.upsert",
        sessionID: this.sessionID,
        mode: "full",
        message: materialize(message),
      });
      return;
    }
    if (frame.type === "session.inbox.cancelled") {
      const messageID = id(frame.data.inboxID) as MessageID;
      if (!this.#messages.delete(messageID)) return;
      this.#publish({
        type: "message.remove",
        sessionID: this.sessionID,
        messageID,
      });
      return;
    }
    const messageID = text(frame.data.assistantMessageID) as
      | MessageID
      | undefined;
    if (!messageID) return;
    const message = this.#message(
      messageID,
      number(frame.data.started) ?? frame.created,
    );
    if (frame.type.startsWith("session.text.")) {
      this.#text(message, frame, "text");
    }
    if (frame.type.startsWith("session.reasoning.")) {
      this.#text(message, frame, "reasoning");
    }
    if (frame.type.startsWith("session.tool.")) this.#tool(message, frame);
  }
}
