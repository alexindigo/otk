// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  PartFact,
  PromptPartInput,
  ReportPort,
  SelectionFact,
  SessionID,
  StreamID,
  ToolCallFact,
  TranscriptReport,
} from "@otk/contract";
import { AdapterFailure, object, text } from "./acp.ts";

export type PromptBlock = { type: "text"; text: string } | {
  type: "image";
  data: string;
  mimeType: string;
};
type Turn = { id: string; assistant?: MessageFact; user?: MessageFact };

export function promptBlocks(
  parts: readonly PromptPartInput[],
  image: boolean,
): PromptBlock[] {
  return parts.map(function block(part) {
    if (part.kind === "text" && part.text !== undefined) {
      return { type: "text", text: part.text };
    }
    if (
      image && part.kind === "file" && part.source === "upload" &&
      part.mime?.startsWith("image/") && part.dataBase64 !== undefined
    ) {
      return { type: "image", data: part.dataBase64, mimeType: part.mime };
    }
    throw new AdapterFailure(
      "unsupported",
      "This attachment type is unavailable in ACP",
    );
  });
}

function buildUserParts(
  messageID: string,
  blocks: readonly PromptBlock[],
): PartFact[] {
  return blocks.flatMap(function buildPart(block, index): PartFact[] {
    const id = `${messageID}:input:${index}`;
    if (block.type === "image") {
      return [{ kind: "file", id, name: "Image", mime: block.mimeType }];
    }
    if (!block.text) return [];
    return [{ kind: "text", id, synthetic: false, text: block.text }];
  });
}

function cloneMessage(message: MessageFact): MessageFact {
  return structuredClone(message);
}

function boundedToolText(value: string, limit: number): {
  value: string;
  truncated: boolean;
} {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= limit) return { value, truncated: false };
  return {
    value: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }),
    truncated: true,
  };
}

function toolSummary(
  update: Record<string, unknown>,
  title: string,
  name: string,
  previous?: ToolCallFact,
): string {
  if (title !== "Tool call" && title !== name) return title;
  const location = Array.isArray(update.locations)
    ? object(update.locations[0])
    : undefined;
  const previousLocation = previous?.summary !== previous?.title
    ? previous?.summary
    : undefined;
  return text(location?.path)?.trim() || previousLocation || title;
}

function toolOutput(
  update: Record<string, unknown>,
  previous?: ToolCallFact,
): Pick<ToolCallFact, "output" | "outputTruncated"> {
  const content = Array.isArray(update.content)
    ? update.content.flatMap(toolText).join("\n")
    : undefined;
  const raw = update.rawOutput;
  const output = content?.trim() ? content : text(raw) ?? JSON.stringify(raw);
  if (output === undefined) {
    return {
      output: previous?.output,
      ...(previous?.outputTruncated ? { outputTruncated: true } : {}),
    };
  }
  const preview = boundedToolText(output, 64 * 1024);
  return {
    output: preview.value,
    ...(preview.truncated ? { outputTruncated: true } : {}),
  };
}

export function toolUpdate(
  update: Record<string, unknown>,
  previous?: ToolCallFact,
): ToolCallFact | undefined {
  const callID = text(update.toolCallId);
  if (!callID) return;
  const title = text(update.title)?.trim() || previous?.title || "Tool call";
  const name = text(update.name)?.trim() || previous?.name || title;
  const status = update.status === "in_progress"
    ? "running"
    : update.status === "completed"
    ? "completed"
    : update.status === "failed"
    ? "error"
    : update.status === "pending"
    ? "pending"
    : previous?.status ?? "pending";
  const rawInput = update.rawInput === undefined
    ? undefined
    : JSON.stringify(update.rawInput);
  const input = rawInput === undefined
    ? previous?.input
    : boundedToolText(rawInput, 16 * 1024).value;
  return {
    kind: "external",
    callID,
    title,
    name,
    summary: toolSummary(update, title, name, previous),
    status,
    ...(input !== undefined ? { input } : {}),
    ...toolOutput(update, previous),
    time: {},
  };
}

function toolText(item: unknown): string[] {
  const value = object(item);
  const block = value?.type === "content" ? object(value.content) : undefined;
  return block?.type === "text" && typeof block.text === "string"
    ? [block.text]
    : [];
}

/** An ingress decoder per live turn or isolated replay, never a durable store. */
export class Transcript {
  readonly messages: MessageFact[] = [];
  readonly #tools = new Map<string, ToolCallFact>();
  #turn?: Turn;

  constructor(
    readonly sessionID: SessionID,
    readonly report: ReportPort,
    readonly stream?: StreamID,
  ) {}

  #emit(facts: Omit<TranscriptReport, "session" | "stream">) {
    if (this.stream) {
      this.report.transcript({
        stream: this.stream,
        session: this.sessionID,
        ...facts,
      });
    }
  }

  #add(message: MessageFact) {
    this.messages.push(message);
    this.#emit({ upsert: { messages: [{ ...message, parts: [] }] } });
  }

  begin(
    messageID: string,
    blocks: readonly PromptBlock[],
    selection: SelectionFact,
    at: number,
  ) {
    const user: MessageFact = {
      id: messageID,
      role: "user",
      time: { created: at },
      parts: buildUserParts(messageID, blocks),
      ...selection,
    };
    this.messages.push(user);
    this.#turn = { id: messageID, user };
    this.#emit({ upsert: { messages: [cloneMessage(user)] } });
  }

  snapshot(): MessageFact[] {
    return this.messages.map(cloneMessage);
  }

  #user(at: number): MessageFact {
    const turn = this.#turn ??= { id: `acp:${this.messages.length}:user` };
    if (turn.user) return turn.user;
    const message: MessageFact = {
      id: turn.id,
      role: "user",
      time: { created: at },
      parts: [],
    };
    this.#add(message);
    return turn.user = message;
  }

  #assistant(at: number, selection: SelectionFact): MessageFact {
    const turn = this.#turn ??= { id: `acp:${this.messages.length}:unknown` };
    if (turn.assistant) return turn.assistant;
    const message: MessageFact = {
      id: `${turn.id}:assistant`,
      role: "assistant",
      ...(turn.user ? { replyTo: turn.user.id } : {}),
      time: { created: at },
      agent: selection.agent ?? "",
      model: selection.model ?? { provider: "antigravity", model: "" },
      tokens: {
        input: null,
        output: null,
        reasoning: null,
        cache: { read: null, write: null },
      },
      cost: null,
      interrupted: false,
      parts: [],
    };
    this.#add(message);
    if (this.stream) {
      this.report.sessions({
        stream: this.stream,
        activity: [{
          session: this.sessionID,
          state: "busy",
          reply: message.id,
          at,
        }],
      });
    }
    return turn.assistant = message;
  }

  #part(message: MessageFact, part: PartFact, publish = true) {
    const slot = message.parts.findIndex((entry) => entry.id === part.id);
    if (slot === -1) message.parts.push(part);
    else message.parts[slot] = part;
    if (publish) {
      this.#emit({ upsert: { parts: [{ message: message.id, part }] } });
    }
  }

  #content(
    message: MessageFact,
    id: string,
    kind: "text" | "reasoning",
    value: unknown,
    at: number,
  ) {
    const block = object(value);
    if (!block) return;
    if (
      block.type === "image" && typeof block.mimeType === "string" &&
      text(block.data)
    ) {
      this.#part(message, {
        kind: "file",
        id,
        name: "Image",
        mime: block.mimeType,
      });
      return;
    }
    if (
      block.type !== "text" || typeof block.text !== "string" || !block.text
    ) return;
    const previous = message.parts.find(function match(part) {
      return part.id === id;
    });
    const raw = previous?.text ?? "";
    const identity: PartFact = previous ??
      (kind === "text"
        ? { kind, id, synthetic: false }
        : { kind, id, time: { start: at } });
    const next = { ...identity, text: raw + block.text };
    if (message.role !== "assistant") {
      this.#part(message, next, Boolean(this.stream));
      return;
    }
    if (this.stream && !previous) this.#part(message, identity);
    this.#part(message, next, false);
    this.#emit({
      append: [{
        message: message.id,
        part: id,
        offset: raw.length,
        text: block.text,
      }],
    });
  }

  update(value: unknown, selection: SelectionFact, at: number) {
    const update = object(value);
    if (!update) return;
    const variant = update.sessionUpdate;
    if (variant === "user_message_chunk") {
      if (this.stream) return; // session/prompt already supplied the exact caller-owned input.
      if (this.#turn?.assistant) this.end();
      const key = text(update.messageId);
      if (key && this.#turn?.id !== `acp:user:${key}`) {
        this.#turn = { id: `acp:user:${key}` };
      }
      const message = this.#user(at);
      this.#content(message, `${message.id}:text`, "text", update.content, at);
    } else if (
      variant === "agent_message_chunk" || variant === "agent_thought_chunk"
    ) {
      const message = this.#assistant(at, selection);
      const kind = variant === "agent_message_chunk" ? "text" : "reasoning";
      const previous = message.parts.at(-1);
      const id = previous?.kind === kind
        ? previous.id
        : `${message.id}:${kind}:${message.parts.length}`;
      this.#content(message, id, kind, update.content, at);
    } else if (variant === "tool_call" || variant === "tool_call_update") {
      const id = text(update.toolCallId);
      if (!id) return;
      const call = toolUpdate(update, this.#tools.get(id));
      if (!call) return;
      this.#tools.set(id, call);
      this.#part(this.#assistant(at, selection), {
        kind: "tool",
        id: `acp:tool:${id}`,
        call,
      });
    }
  }

  end(at?: number, interrupted = false) {
    const assistant = this.#turn?.assistant;
    this.#turn = undefined;
    if (!assistant) return;
    const streamedParts = assistant.parts.filter(function streamed(part) {
      return part.kind === "text" || part.kind === "reasoning";
    });
    const closedReasoning: { message: string; part: PartFact }[] = [];
    for (const part of streamedParts) {
      if (
        part.kind === "reasoning" && at !== undefined && part.time &&
        part.time.end === undefined
      ) {
        part.time = { ...part.time, end: at };
        closedReasoning.push({ message: assistant.id, part });
      }
    }
    assistant.terminal = true;
    assistant.interrupted = interrupted;
    if (at !== undefined) assistant.time.completed = at;
    // Refresh reasoning identities before the bridge seals their canonical
    // bodies. Send the terminal message only after those parts are sealed.
    this.#emit({
      ...(closedReasoning.length && { upsert: { parts: closedReasoning } }),
      ended: streamedParts.map(function partKey(part) {
        return { message: assistant.id, part: part.id };
      }),
      final: streamedParts.map(function canonical(part) {
        return {
          key: { message: assistant.id, part: part.id },
          kind: part.kind,
          text: part.text ?? "",
        };
      }),
    });
    this.#emit({ upsert: { messages: [cloneMessage(assistant)] } });
    if (this.stream) {
      this.report.sessions({
        stream: this.stream,
        activity: [{
          session: this.sessionID,
          state: "ended",
          outcome: interrupted ? "aborted" : "idle",
          reply: assistant.id,
          at,
        }],
      });
    }
  }
}
