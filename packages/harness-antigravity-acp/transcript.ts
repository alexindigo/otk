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
import { closeOpenTool, toolUpdate } from "./protocol.ts";

export type PromptBlock = { type: "text"; text: string } | {
  type: "image";
  data: string;
  mimeType: string;
};
type Turn = { id: string; assistant?: MessageFact; user?: MessageFact };
type TurnSettlement = {
  interrupted?: boolean;
  tokens?: MessageFact["tokens"];
  failure?: MessageFact["error"];
};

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

  tool(callID: string): ToolCallFact | undefined {
    return this.#tools.get(callID);
  }

  lastText(): string | undefined {
    return this.#turn?.assistant?.parts
      .filter((part) => part.kind === "text")
      .map((part) => part.text ?? "")
      .join("\n") || undefined;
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
    if (variant === "usage_update") return;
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
      const call = toolUpdate(update, this.tool(id));
      if (!call) return;
      this.#tools.set(id, call);
      this.#part(this.#assistant(at, selection), {
        kind: "tool",
        id: `acp:tool:${id}`,
        call,
      });
    }
  }

  #settleTools(assistant: MessageFact, settle: TurnSettlement) {
    const outcome = settle.interrupted || settle.failure
      ? "error"
      : "completed";
    for (const part of assistant.parts) {
      if (part.kind !== "tool" || !part.call) continue;
      const call = closeOpenTool(part.call, outcome, settle.failure?.message);
      if (call === part.call) continue;
      this.#tools.set(call.callID, call);
      this.#part(assistant, { ...part, call });
    }
  }

  #endActivity(
    at: number | undefined,
    settle: TurnSettlement,
    assistant?: MessageFact,
  ) {
    if (!this.stream || (!assistant && !settle.failure)) return;
    this.report.sessions({
      stream: this.stream,
      activity: [{
        session: this.sessionID,
        state: "ended",
        outcome: settle.failure
          ? "error"
          : settle.interrupted
          ? "aborted"
          : "idle",
        ...(settle.failure ? { cause: settle.failure.message } : {}),
        ...(assistant ? { reply: assistant.id } : {}),
        at,
      }],
    });
  }

  end(at?: number, settle: TurnSettlement = {}) {
    const assistant = this.#turn?.assistant;
    this.#turn = undefined;
    if (!assistant) {
      this.#endActivity(at, settle);
      return;
    }
    this.#settleTools(assistant, settle);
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
    assistant.interrupted = !settle.failure && (settle.interrupted ?? false);
    if (settle.tokens) assistant.tokens = settle.tokens;
    if (settle.failure) assistant.error = settle.failure;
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
    this.#endActivity(at, settle, assistant);
  }
}
