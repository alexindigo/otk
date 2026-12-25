// SPDX-License-Identifier: LGPL-3.0-only
import { parseJsonRecord } from "@otk/json";
import type {
  MessageFact,
  ModelFact,
  PartFact,
  SelectionFact,
  SessionID,
  TokenFact,
  TranscriptReport,
} from "@otk/contract";
import { count, object, objects, type ObjectValue, text } from "./failure.ts";
import {
  agentOf,
  finishTool,
  interruptTool,
  isOpen,
  openTool,
  toolFields,
} from "./tools.ts";

export const providerID = "anthropic";

/** The members this mapping reads. A live SDK frame and a stored session
 * message both have this shape, which is what keeps their IDs equal. */
export interface Frame {
  type: string;
  subtype?: string;
  uuid?: string;
  message?: unknown;
  timestamp?: string;
  content?: unknown;
  isSynthetic?: boolean;
  is_meta?: boolean;
  isCompactSummary?: boolean;
  origin?: unknown;
  supersedes?: readonly string[];
  tool_use_result?: unknown;
  tool_result_meta?: unknown;
  /** Set when nobody was there to answer an ask. */
  toolDenialUnanswered?: unknown;
}

export type Changes = Omit<TranscriptReport, "stream" | "session">;

type StreamKind = "text" | "reasoning";
type Block = { kind: StreamKind; part?: PartFact } | {
  kind: "tool";
  part: PartFact;
  json: string;
  shown: number;
} | { kind: "other" };

interface Entry {
  fact: MessageFact;
  /** How many blocks of each kind the stream and the full frames have given. */
  streamed: Record<StreamKind, number>;
  framed: Record<StreamKind, number>;
  blocks: Map<number, Block>;
  uuids: Set<string>;
  /** The last stored entry of the message, its tool results included. */
  last?: string;
  lastAt: number;
}

const localOutput =
  /^<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>$/;
const localCommand =
  /^\s*<command-name>([\s\S]*?)<\/command-name>[\s\S]*?(?:<command-args>([\s\S]*?)<\/command-args>|$)/;
/** Refusals only: a call that was stopped while it ran is not one. */
const refused = /^(?:user-rejected|permission-rule|automode-)/;
const interruption = /^\[Request interrupted by user(?: for tool use)?\]$/;
const partialInputLimit = 64 * 1024;

export function modelFact(model: string): ModelFact {
  return { provider: providerID, model };
}

/** Output counts include thinking; OTK shows the two apart. */
export function tokenFact(value: unknown): TokenFact | undefined {
  const usage = object(value);
  if (!usage) return;
  const output = count(usage.output_tokens) ?? null;
  // Claude Code stores 0 where the model service did not mention thinking.
  const reasoning =
    count(object(usage.output_tokens_details)?.thinking_tokens) ??
      (output === null ? null : 0);
  return {
    input: count(usage.input_tokens) ?? null,
    output: output === null ? null : Math.max(0, output - (reasoning ?? 0)),
    reasoning,
    cache: {
      read: count(usage.cache_read_input_tokens) ?? null,
      write: count(usage.cache_creation_input_tokens) ?? null,
    },
  };
}

function contentBlocks(content: unknown): ObjectValue[] {
  return typeof content === "string"
    ? [{ type: "text", text: content }]
    : objects(content);
}

export function userParts(id: string, content: unknown): PartFact[] {
  return contentBlocks(content).flatMap((block, index): PartFact[] => {
    const part = `${id}:input:${index}`;
    if (block.type === "text") {
      const value = typedText(text(block.text) ?? "");
      return value
        ? [{ kind: "text", id: part, synthetic: false, text: value }]
        : [];
    }
    if (block.type !== "image" && block.type !== "document") return [];
    const image = block.type === "image";
    return [{
      kind: "file",
      id: part,
      name: text(block.title) ?? (image ? "Image" : "Document"),
      mime: text(object(block.source)?.media_type) ??
        (image ? "image/*" : "application/pdf"),
    }];
  });
}

/** A slash command is stored in Claude Code's own markup; show what was typed. */
export function typedText(value: string): string {
  const [, name, args] = localCommand.exec(value) ?? [];
  return name === undefined ? value : `${name} ${args ?? ""}`.trim();
}

/** What a person typed. Undefined: Claude Code's own note in a user message. */
export function promptWords(value: string): string | undefined {
  return interruption.test(value) || localOutput.test(value) ||
      /^\s*<(?:bash-|task-notification)/.test(value)
    ? undefined
    : typedText(value);
}

/** Only what a person wrote is a prompt. */
export function syntheticUser(
  frame: Pick<Frame, "origin" | "isSynthetic" | "is_meta">,
): boolean {
  const kind = text(object(frame.origin)?.kind);
  return frame.isSynthetic === true || frame.is_meta === true ||
    kind !== undefined && kind !== "human";
}

type Ended = "denied" | "stopped";

/** How a call ended without a result of its own. A call that was stopped while
 * it ran carries the marks of a refusal too. */
function endedCalls(frame: Frame): Map<string, Ended> {
  return new Map(
    objects(frame.tool_result_meta).flatMap((row): [string, Ended][] => {
      const id = text(row.id);
      if (!id) return [];
      if (
        frame.toolDenialUnanswered !== undefined ||
        /^stopped/.test(text(row.call_ended) ?? "")
      ) {
        return [[id, "stopped"]];
      }
      return refused.test(text(row.non_execution_kind) ?? "")
        ? [[id, "denied"]]
        : [];
    }),
  );
}

/** One conversation built from full frames, and while it is live also from
 * partial ones. Order is the order in which Claude Code keeps the messages. */
export class Conversation {
  readonly #entries: Entry[] = [];
  readonly #byID = new Map<string, Entry>();
  readonly #tools = new Map<string, { entry: Entry; part: PartFact }>();
  readonly #seen = new Set<string>();
  #prompt?: string;
  #open?: Entry;
  /** A compaction was the last thing seen; its summary comes next. */
  #boundary = false;
  #changes: Changes = {};

  constructor(
    private readonly ports: {
      /** The subagent session a tool call started, when it is known. */
      child?(callID: string): SessionID | undefined;
      agent?(agentID: string): SessionID;
    } = {},
  ) {}

  get messages(): MessageFact[] {
    return this.page(0);
  }

  page(start: number, end?: number): MessageFact[] {
    return this.#entries.slice(start, end).map(({ fact }) =>
      structuredClone(fact)
    );
  }

  get lastModel(): string | undefined {
    return this.#entries.findLast(({ fact }) =>
      fact.role === "assistant" && fact.model
    )?.fact.model?.model;
  }

  get length(): number {
    return this.#entries.length;
  }

  has(id: string): boolean {
    return this.#byID.has(id);
  }

  /** Claude Code's own ID of the end of a message, to cut a fork there. */
  boundary(id: string): string | undefined {
    const entry = this.#byID.get(id);
    return entry && (entry.last ?? entry.fact.id);
  }

  /** What a turn cost belongs to the turn; it is shown on its last reply. */
  charge(cost: number) {
    const entry = this.#entries.findLast(({ fact }) =>
      fact.role === "assistant"
    );
    if (!entry) return;
    entry.fact.cost = cost;
    this.#changed(entry);
  }

  tool(callID: string) {
    return this.#tools.get(callID)?.part.call;
  }

  /** What changed since the last call, in OTK's report form. */
  drain(): Changes | undefined {
    const changes = this.#changes;
    this.#changes = {};
    return Object.keys(changes).length ? changes : undefined;
  }

  prompt(
    id: string,
    content: unknown,
    at: number,
    selection: SelectionFact = {},
    correlation?: string,
  ) {
    if (this.#seen.has(id)) return;
    this.#seen.add(id);
    this.#ask(id, content, at, selection, correlation);
  }

  #ask(
    id: string,
    content: unknown,
    at: number,
    selection: SelectionFact = {},
    correlation?: string,
  ) {
    this.settle();
    this.#prompt = id;
    this.#add({
      id,
      role: "user",
      time: { created: at },
      parts: userParts(id, content),
      ...selection,
      ...(correlation !== undefined && { correlation }),
    });
  }

  apply(frame: Frame, now: number) {
    const parsed = Date.parse(frame.timestamp ?? "");
    const at = Number.isFinite(parsed) ? parsed : now;
    if (frame.uuid) {
      if (this.#seen.has(frame.uuid)) return;
      this.#seen.add(frame.uuid);
    }
    for (const uuid of frame.supersedes ?? []) this.#supersede(uuid);
    if (frame.type === "assistant") this.#assistant(frame, at);
    else if (frame.type === "user") this.#user(frame, at);
    else if (frame.type === "system") this.#system(frame, at);
  }

  #user(frame: Frame, at: number) {
    const { uuid } = frame, content = object(frame.message)?.content;
    const blocks = contentBlocks(content);
    const results = blocks.filter(({ type }) => type === "tool_result");
    if (results.length) {
      const ended = endedCalls(frame);
      for (const result of results) {
        this.#result(result, frame.tool_use_result, ended, at, uuid);
      }
      return;
    }
    const only = blocks.length === 1 ? text(blocks[0].text) : undefined;
    if (only !== undefined && interruption.test(only)) {
      this.settle({ interrupted: true, at });
      return;
    }
    if (!uuid) return;
    const summary = frame.isCompactSummary ||
      this.#boundary && syntheticUser(frame);
    this.#boundary = false;
    const output = only === undefined ? undefined : localOutput.exec(only)?.[1];
    if (text(object(frame.origin)?.kind) === "task-notification") {
      // The task itself shows how it ended; live output has no such message.
    } else if (summary) this.#context(uuid, content, "compaction", at);
    else if (output !== undefined) {
      this.#context(uuid, output.trim(), "synthetic", at);
    } else if (syntheticUser(frame)) {
      this.#context(uuid, content, "synthetic", at);
    } else this.#ask(uuid, content, at);
  }

  #context(id: string, content: unknown, origin: string, at: number) {
    const parts = userParts(id, content);
    if (!parts.length) return;
    this.#add({ id, role: "user", origin, time: { created: at }, parts });
  }

  #system(frame: Frame, at: number) {
    if (!frame.uuid || frame.subtype !== "compact_boundary") return;
    this.settle({ at });
    this.#boundary = true;
    this.#add({
      id: frame.uuid,
      role: "context",
      time: { created: at },
      parts: [{
        kind: "compaction",
        id: `${frame.uuid}:compaction`,
        status: "completed",
      }],
    });
  }

  #assistant(frame: Frame, at: number) {
    const message = object(frame.message);
    const id = text(message?.id) ?? frame.uuid;
    if (!message || !id) return;
    const entry = this.#reply(id, text(message.model), at);
    if (frame.uuid) {
      entry.uuids.add(frame.uuid);
      entry.last = frame.uuid;
    }
    entry.lastAt = at;
    if (message.stop_reason != null || !entry.fact.tokens) {
      const tokens = tokenFact(message.usage);
      if (tokens) entry.fact.tokens = tokens;
    }
    for (const block of objects(message.content)) {
      if (block.type === "text") this.#full(entry, "text", block.text, at);
      else if (block.type === "thinking") {
        this.#full(entry, "reasoning", block.thinking, at);
      } else if (block.type === "tool_use") this.#call(entry, block, at);
    }
    this.#changed(entry);
  }

  #reply(id: string, model: string | undefined, at: number): Entry {
    const known = this.#byID.get(id);
    if (known) return known;
    this.settle();
    const entry = this.#add({
      id,
      role: "assistant",
      ...(this.#prompt && { replyTo: this.#prompt }),
      time: { created: at },
      agent: "",
      ...(model && model !== "<synthetic>" && { model: modelFact(model) }),
      cost: null,
      interrupted: false,
      parts: [],
    });
    return this.#open = entry;
  }

  /** A complete text or thinking block: the canonical form of what streamed. */
  #full(entry: Entry, kind: StreamKind, value: unknown, at: number) {
    const full = text(value);
    if (!full) return;
    const id = `${entry.fact.id}:${kind}:${entry.framed[kind]++}`;
    const slot = entry.fact.parts.find((part) => part.id === id);
    const part = slot ?? this.#streamPart(kind, id, at);
    if (!slot) entry.fact.parts.push(part);
    const streamed = slot?.text;
    part.text = full;
    if (part.time) part.time = { ...part.time, end: at };
    if (streamed === undefined || part.time || streamed !== full) {
      this.#partChanged(entry, part);
    }
    if (streamed === undefined) return;
    const key = { message: entry.fact.id, part: id };
    (this.#changes.ended ??= []).push(key);
    (this.#changes.final ??= []).push({ key, text: full, kind });
  }

  #streamPart(kind: StreamKind, id: string, at: number): PartFact {
    return kind === "text"
      ? { kind, id, synthetic: false, text: "" }
      : { kind, id, text: "", time: { start: at } };
  }

  #call(entry: Entry, block: ObjectValue, at: number) {
    const callID = text(block.id), name = text(block.name);
    if (!callID || !name) return;
    const known = this.#tools.get(callID);
    const call = openTool(
      callID,
      name,
      object(block.input) ?? {},
      known?.part.call?.time.start ?? at,
    );
    const child = this.ports.child?.(callID);
    if (child) call.childSessionID = child;
    if (known) known.part.call = call;
    const part = known?.part ?? { kind: "tool", id: callID, call };
    if (!known) {
      entry.fact.parts.push(part);
      this.#tools.set(callID, { entry, part });
    }
    this.#partChanged(entry, part);
  }

  #result(
    block: ObjectValue,
    detail: unknown,
    ended: ReadonlyMap<string, Ended>,
    at: number,
    uuid?: string,
  ) {
    const callID = text(block.tool_use_id);
    const known = callID ? this.#tools.get(callID) : undefined;
    if (!callID || !known?.part.call) return;
    const agent = agentOf(detail);
    known.part.call = finishTool(known.part.call, {
      content: block.content,
      failed: block.is_error === true,
      ended: ended.get(callID),
      at,
      child: this.ports.child?.(callID) ??
        (agent ? this.ports.agent?.(agent) : undefined),
    });
    known.entry.lastAt = at;
    known.entry.last = uuid ?? known.entry.last;
    this.#partChanged(known.entry, known.part);
  }

  /** A subagent became known while its call is still running. */
  startedAgent(callID: string, agent: string) {
    const child = this.ports.agent?.(agent), known = this.#tools.get(callID);
    if (!child || !known?.part.call) return;
    known.part.call = { ...known.part.call, childSessionID: child };
    this.#partChanged(known.entry, known.part);
  }

  /** A partial message event of the Messages API. */
  stream(value: unknown, now: number) {
    const event = object(value);
    if (event?.type === "message_start") {
      const message = object(event.message), id = text(message?.id);
      if (id) this.#reply(id, text(message?.model), now);
      return;
    }
    const entry = this.#open;
    if (!event || !entry) return;
    if (event.type === "message_delta") {
      const tokens = tokenFact({
        ...entry.fact.tokens && nativeUsage(entry.fact.tokens),
        ...object(event.usage),
      });
      if (tokens) entry.fact.tokens = tokens;
      this.#changed(entry);
      return;
    }
    const index = count(event.index);
    if (index === undefined) return;
    if (event.type === "content_block_start") {
      this.#startBlock(entry, index, object(event.content_block), now);
    } else if (event.type === "content_block_delta") {
      this.#delta(entry, entry.blocks.get(index), object(event.delta), now);
    }
  }

  #startBlock(
    entry: Entry,
    index: number,
    block: ObjectValue | undefined,
    now: number,
  ) {
    if (block?.type === "text") entry.blocks.set(index, { kind: "text" });
    else if (block?.type === "thinking") {
      entry.blocks.set(index, { kind: "reasoning" });
    } else if (block?.type === "tool_use" && text(block.id)) {
      const callID = text(block.id)!;
      if (this.#tools.has(callID)) return;
      const part: PartFact = {
        kind: "tool",
        id: callID,
        call: openTool(callID, text(block.name) ?? "Tool", {}, now, "pending"),
      };
      entry.fact.parts.push(part);
      this.#tools.set(callID, { entry, part });
      entry.blocks.set(index, {
        kind: "tool",
        part,
        json: "",
        shown: 0,
      });
      this.#partChanged(entry, part);
    } else entry.blocks.set(index, { kind: "other" });
  }

  #delta(
    entry: Entry,
    block: Block | undefined,
    delta: ObjectValue | undefined,
    now: number,
  ) {
    if (!block || !delta) return;
    if (block.kind === "tool") {
      if (block.json.length < partialInputLimit) {
        block.json += text(delta.partial_json) ?? "";
      }
      return;
    }
    if (block.kind === "other") return;
    const added = text(block.kind === "text" ? delta.text : delta.thinking);
    if (!added) return;
    if (!block.part) {
      const id = `${entry.fact.id}:${block.kind}:${entry
        .streamed[block.kind]++}`;
      block.part = this.#streamPart(block.kind, id, now);
      entry.fact.parts.push(block.part);
      this.#partChanged(entry, block.part);
    }
    const offset = block.part.text?.length ?? 0;
    block.part.text = (block.part.text ?? "") + added;
    (this.#changes.append ??= []).push({
      message: entry.fact.id,
      part: block.part.id,
      offset,
      text: added,
    });
  }

  /** Show how far the arguments of a call have come. The caller decides how
   * often, because every step is a full value. */
  refresh() {
    const entry = this.#open;
    for (const block of entry?.blocks.values() ?? []) {
      if (block.kind !== "tool" || block.shown === block.json.length) continue;
      block.shown = block.json.length;
      const { call } = block.part;
      if (!entry || call?.status !== "pending") continue;
      block.part.call = {
        ...call,
        ...toolFields(
          call.sourceName ?? "",
          parseJsonRecord(block.json, { partial: true }),
        ),
      };
      this.#partChanged(entry, block.part);
    }
  }

  get streamingArguments(): boolean {
    return [...this.#open?.blocks.values() ?? []].some((block) =>
      block.kind === "tool" && block.shown !== block.json.length &&
      block.part.call?.status === "pending"
    );
  }

  /** Finish the open reply. Without an outcome, the next message proved it. */
  settle(
    { interrupted = false, at }: { interrupted?: boolean; at?: number } = {},
  ) {
    const entry = this.#open;
    if (!entry) return;
    this.#open = undefined;
    const { fact } = entry, end = at ?? entry.lastAt;
    for (const part of fact.parts) {
      if (part.kind === "tool" && part.call && isOpen(part.call)) {
        if (!interrupted && at === undefined) continue;
        part.call = interruptTool(part.call, end);
        interrupted = true;
        this.#partChanged(entry, part);
      }
    }
    this.#seal(entry, end);
    fact.terminal = true;
    fact.interrupted = interrupted;
    fact.time = { ...fact.time, completed: end };
    this.#changed(entry);
  }

  /** Nothing more will come: the turn, or the process that ran it, is over. */
  finish(outcome: { interrupted?: boolean; at?: number } = {}) {
    const open = this.#open;
    this.settle({ ...outcome, at: outcome.at ?? open?.lastAt });
    for (const { entry, part } of this.#tools.values()) {
      if (!part.call || !isOpen(part.call)) continue;
      part.call = interruptTool(part.call, outcome.at ?? entry.lastAt);
      this.#partChanged(entry, part);
    }
  }

  /** Text whose full frame never came is final as it streamed. */
  #seal(entry: Entry, at: number) {
    for (const kind of ["text", "reasoning"] as const) {
      while (entry.framed[kind] < entry.streamed[kind]) {
        const id = `${entry.fact.id}:${kind}:${entry.framed[kind]}`;
        const part = entry.fact.parts.find((part) => part.id === id);
        this.#full(entry, kind, part?.text, at);
        if (!part?.text) entry.framed[kind]++;
      }
    }
  }

  #supersede(uuid: string) {
    const entry = this.#entries.find(({ fact, uuids }) =>
      fact.id === uuid || uuids.has(uuid)
    );
    if (!entry) return;
    this.#entries.splice(this.#entries.indexOf(entry), 1);
    this.#byID.delete(entry.fact.id);
    if (this.#open === entry) this.#open = undefined;
    const remove = this.#changes.remove ??= {};
    (remove.messages ??= []).push(entry.fact.id);
  }

  #add(fact: MessageFact): Entry {
    const last = this.#entries.at(-1)?.fact.sourceOrder;
    fact.sourceOrder = last === undefined ? 0 : last + 1;
    const entry: Entry = {
      fact,
      streamed: { text: 0, reasoning: 0 },
      framed: { text: 0, reasoning: 0 },
      blocks: new Map(),
      uuids: new Set(),
      lastAt: fact.time.created,
    };
    this.#entries.push(entry);
    this.#byID.set(fact.id, entry);
    this.#changed(entry);
    return entry;
  }

  #changed({ fact }: Entry) {
    const upsert = this.#changes.upsert ??= {};
    const messages = upsert.messages ??= [];
    const at = messages.findIndex(({ id }) => id === fact.id);
    const value = structuredClone(fact);
    if (at < 0) messages.push(value);
    else messages[at] = value;
  }

  #partChanged({ fact }: Entry, part: PartFact) {
    const upsert = this.#changes.upsert ??= {};
    const parts = upsert.parts ??= [];
    const at = parts.findIndex((row) => row.part.id === part.id);
    const value = { message: fact.id, part: structuredClone(part) };
    if (at < 0) parts.push(value);
    else parts[at] = value;
  }
}

function nativeUsage({ input, output, reasoning, cache }: TokenFact) {
  return {
    input_tokens: input,
    output_tokens: output === null ? null : output + (reasoning ?? 0),
    output_tokens_details: { thinking_tokens: reasoning },
    cache_read_input_tokens: cache.read,
    cache_creation_input_tokens: cache.write,
  };
}

/** A stored conversation. Unless its session is running, its last reply is over
 * and whatever it still waited for will never come. */
export function storedConversation(
  frames: readonly Frame[],
  ports?: ConstructorParameters<typeof Conversation>[0],
  running = false,
): Conversation {
  const conversation = new Conversation(ports);
  for (const frame of frames) conversation.apply(frame, 0);
  if (!running) conversation.finish();
  conversation.drain();
  return conversation;
}
