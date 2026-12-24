// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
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
import { childCall, forwardedToolPart } from "./children.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import { closeOpenTool, toolUpdate } from "./protocol.ts";

export type PromptBlock = { type: "text"; text: string } | {
  type: "image";
  data: string;
  mimeType: string;
};
type Turn = {
  id: string;
  startedAt?: number;
  continuation?: boolean;
  assistant?: MessageFact;
  user?: MessageFact;
};

type TurnSettlement = {
  interrupted?: boolean;
  failed?: boolean;
  tokens?: MessageFact["tokens"];
  failure?: MessageFact["error"];
};

export type AcpTerminal = {
  at: number;
  runID: string;
  outcome: "succeeded" | "failed" | "interrupted";
};

export function acpActivityFact({
  session,
  title,
  state,
  reply,
  runID,
  startedAt,
  at,
  outcome,
  cause,
  terminal,
  live = false,
}: {
  session: SessionID;
  title?: string;
  state: "busy" | "idle" | "ended";
  reply?: string;
  runID?: string;
  startedAt?: number;
  at?: number;
  outcome?: "idle" | "aborted" | "error";
  cause?: string;
  terminal?: AcpTerminal;
  live?: boolean;
}): ActivityFact {
  const id = runID ?? reply ?? session;
  const activity = {
    session,
    state,
    ...(reply !== undefined ? { reply } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(cause !== undefined ? { cause } : {}),
  };
  if (state === "busy") {
    return {
      ...activity,
      work: {
        keys: [id],
        fresh: true,
        items: [{
          id,
          kind: "execution",
          label: "Execution",
          title: title || "Untitled session",
          ...(startedAt !== undefined ? { startedAt } : {}),
        }],
      },
    };
  }
  const evidence = terminal ?? (state === "ended" && at !== undefined
    ? {
      at,
      runID: id,
      outcome: outcome === "aborted"
        ? "interrupted"
        : outcome === "error"
        ? "failed"
        : "succeeded",
    } satisfies AcpTerminal
    : undefined);
  return {
    ...activity,
    work: { keys: [], fresh: true, items: [] },
    ...(evidence && {
      ...(live && evidence.outcome === "succeeded"
        ? { completion: { pending: [], confirmed: evidence.at } }
        : {}),
      terminal: {
        terminal: evidence.at,
        runID: evidence.runID,
        outcome: evidence.outcome,
        ...(live ? { origin: "live", observedLive: true } : {}),
      },
    }),
  };
}

const imageTypes = new Set([
  "image/bmp",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const maxImageBytes = 30 * 1024 * 1024;

function decodedImageBytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const length = base64.length - padding;
  if (
    length % 4 === 1 || (padding && base64.length % 4) ||
    /[^A-Za-z0-9+/]/.test(base64.slice(0, length))
  ) throw new AdapterFailure("params", "Invalid base64 for an ACP image");
  return Math.floor(length * 3 / 4);
}

export function promptBlocks(
  parts: readonly PromptPartInput[],
  image: boolean,
): PromptBlock[] {
  let imageBytes = 0;
  return parts.map(function block(part) {
    if (part.kind === "text" && part.text !== undefined) {
      return { type: "text", text: part.text };
    }
    if (
      image && part.kind === "file" && part.source === "upload" &&
      part.dataBase64 !== undefined
    ) {
      const mimeType = part.mime?.split(";", 1)[0].trim().toLowerCase() ?? "";
      if (!imageTypes.has(mimeType)) {
        throw new AdapterFailure(
          "params",
          "ACP images must be BMP, JPEG, PNG, or WebP",
        );
      }
      imageBytes += decodedImageBytes(part.dataBase64);
      if (imageBytes > maxImageBytes) {
        throw new AdapterFailure(
          "params",
          "ACP images exceed the 30 MiB total limit",
        );
      }
      return { type: "image", data: part.dataBase64, mimeType };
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

export function acpUpdateTimestamp(
  update: Record<string, unknown>,
  fallback: number,
): number {
  for (const value of [update.timestamp, update.createdAt]) {
    const at = typeof value === "number"
      ? value
      : typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)
      ? Date.parse(value)
      : NaN;
    if (Number.isFinite(at) && at > 0 && at <= 8.64e15) return at;
  }
  return fallback;
}

/** An ingress decoder per live turn or isolated replay, never a durable store. */
export class Transcript {
  readonly messages: MessageFact[] = [];
  readonly #tools = new Map<string, ToolCallFact>();
  readonly #sessionNativeId: string;
  #turn?: Turn;

  constructor(
    readonly sessionID: SessionID,
    readonly report: ReportPort,
    readonly stream?: StreamID,
    private readonly title?: () => string | undefined,
    private readonly baseOrder?: number,
  ) {
    this.#sessionNativeId = ids.decode(sessionID);
  }

  #emit(facts: Omit<TranscriptReport, "session" | "stream">) {
    if (this.stream) {
      this.report.transcript({
        stream: this.stream,
        session: this.sessionID,
        ...facts,
      });
    }
  }

  #add(message: MessageFact, includeParts = false) {
    if (this.baseOrder !== undefined) {
      message.sourceOrder = this.baseOrder + this.messages.length;
    }
    this.messages.push(message);
    const published = includeParts
      ? cloneMessage(message)
      : { ...message, parts: [] };
    this.#emit({ upsert: { messages: [published] } });
  }

  open(turnID: string, at: number, user?: MessageFact) {
    this.#turn = { id: turnID, startedAt: at, user, continuation: !user };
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
    this.open(messageID, at, user);
    this.#add(user, true);
  }

  snapshot(): MessageFact[] {
    return this.messages.map(cloneMessage);
  }

  tool(callID: string): ToolCallFact | undefined {
    return this.#tools.get(callID);
  }

  acceptsToolUpdate(callID: string): boolean {
    return this.#tools.has(callID) ||
      !!childCall(callID, this.#sessionNativeId);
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
      id: turn.continuation ? turn.id : `${turn.id}:assistant`,
      role: "assistant",
      ...(turn.user ? { replyTo: turn.user.id } : {}),
      time: { created: at },
      agent: selection.agent ?? "",
      model: selection.model ?? { provider: "antigravity", model: "" },
      ...(!turn.continuation && {
        tokens: {
          input: null,
          output: null,
          reasoning: null,
          cache: { read: null, write: null },
        },
      }),
      cost: null,
      interrupted: false,
      parts: [],
    };
    this.#add(message);
    if (this.stream) {
      this.report.sessions({
        stream: this.stream,
        activity: [acpActivityFact({
          session: this.sessionID,
          title: this.title?.(),
          state: "busy",
          reply: message.id,
          runID: turn.id,
          startedAt: turn.startedAt ?? at,
          at,
        })],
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

  update(value: unknown, selection: SelectionFact, fallback: number) {
    if (this.stream && !this.#turn) return;
    const update = object(value);
    if (!update) return;
    const at = this.stream ? fallback : acpUpdateTimestamp(update, fallback);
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
      const message = this.#assistant(at, selection);
      const child = childCall(id, this.#sessionNativeId);
      this.#part(
        message,
        child
          ? forwardedToolPart(child.childId, call, message.parts)
          : { kind: "tool", id: `acp:tool:${id}`, call },
      );
    }
  }

  #refreshSettledTool(call: ToolCallFact) {
    if (this.#tools.has(call.callID)) this.#tools.set(call.callID, call);
    for (const child of call.children ?? []) this.#refreshSettledTool(child);
  }

  #settleTools(assistant: MessageFact, settle: TurnSettlement) {
    const outcome = settle.interrupted || settle.failed || settle.failure
      ? "error"
      : "completed";
    for (const part of assistant.parts) {
      if (part.kind !== "tool" || !part.call) continue;
      const call = closeOpenTool(part.call, outcome, settle.failure?.message);
      if (call === part.call) continue;
      this.#refreshSettledTool(call);
      this.#part(assistant, { ...part, call });
    }
  }

  #endActivity(
    turn: Turn | undefined,
    at: number | undefined,
    settle: TurnSettlement,
  ): boolean {
    const assistant = turn?.assistant;
    if (!this.stream || (!assistant && !settle.failure)) return false;
    this.report.sessions({
      stream: this.stream,
      activity: [acpActivityFact({
        session: this.sessionID,
        state: "ended",
        outcome: settle.failure || settle.failed
          ? "error"
          : settle.interrupted
          ? "aborted"
          : "idle",
        cause: settle.failure?.message,
        reply: assistant?.id,
        runID: turn?.id,
        at,
        live: true,
      })],
    });
    return true;
  }

  end(at?: number, settle: TurnSettlement = {}): boolean {
    const turn = this.#turn;
    const assistant = turn?.assistant;
    this.#turn = undefined;
    if (!assistant) {
      return this.#endActivity(turn, at, settle);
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
    assistant.interrupted = !settle.failure &&
      (settle.interrupted || settle.failed || false);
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
    return this.#endActivity(turn, at, settle);
  }
}
