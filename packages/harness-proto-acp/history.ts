// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterEvent,
  MessageFact,
  MessageID,
  PartFact,
  PartID,
  SessionID,
  TurnID,
  WatchID,
} from "@otk/adapter";
import { parseJsonRecord } from "@otk/json";
import { requiredText, type Row, rows, text } from "./rpc.ts";

type ToolPart = Extract<PartFact, { readonly kind: "tool" }>;

interface Part {
  fact: PartFact;
  revision: number;
  final: boolean;
}

interface Message {
  readonly id: MessageID;
  readonly role: "assistant" | "user";
  readonly order: number;
  readonly turnID: TurnID;
  readonly parts: Map<PartID, Part>;
}

function materialize(message: Message): MessageFact {
  return {
    ...message,
    parts: [...message.parts.values()].map((part) => part.fact),
  };
}

function toolStatus(update: Row, previous?: ToolPart): ToolPart["status"] {
  switch (update.status) {
    case "in_progress":
      return "running";
    case "failed":
    case "completed":
    case "pending":
    case "cancelled":
      return update.status;
    default:
      return previous?.status ?? "pending";
  }
}

function toolFact(
  update: Row,
  id: PartID,
  callID: string,
  parentPartID: PartID | undefined,
  previous?: ToolPart,
): ToolPart {
  const raw = parseJsonRecord(update.rawOutput);
  const exit = raw.exitCode ?? raw.exit_code;
  // v3 tool parts carry no exit code: a non-zero exit fails the tool and the
  // code is reported in its error text.
  const error = typeof exit === "number" && Number.isInteger(exit)
    ? exit ? `exit code ${exit}` : undefined
    : previous?.error;
  const status = toolStatus(update, previous);
  const content = rows(update.content).flatMap((row) => {
    const block = parseJsonRecord(row.content);
    return block.type === "text" && typeof block.text === "string"
      ? [block.text]
      : [];
  });
  return {
    id,
    kind: "tool",
    name: text(update.title) ?? previous?.name ?? "Tool",
    callID,
    parentPartID,
    status: status === "completed" && error ? "failed" : status,
    input: update.rawInput ?? previous?.input,
    output:
      text(raw.combinedOutput ?? raw.combined_output ?? update.rawOutput) ??
        (content.length ? content.join("\n") : previous?.output),
    error,
  };
}

function childID(rawID: string, sessionID: SessionID): string | undefined {
  const match =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):.+$/i.exec(
      rawID,
    );
  const owner = match?.[1].toLowerCase();
  return owner && owner !== sessionID.toLowerCase() ? owner : undefined;
}

/** One version of a session's history. Another version shares no IDs with it. */
export interface HistoryLineage {
  readonly historyRevision: string;
  readonly idPrefix: string;
}

export class AcpHistory {
  readonly #messages: Message[] = [];
  #turn: TurnID | undefined;
  #turnSequence = 0;
  #current?: Message;
  #watchID?: WatchID;
  #observe?: (event: AdapterEvent) => void;
  #lineage: HistoryLineage;

  constructor(
    readonly sessionID: SessionID,
    observe?: (event: AdapterEvent) => void,
    lineage?: HistoryLineage,
  ) {
    this.#observe = observe;
    this.#lineage = lineage ??
      { historyRevision: crypto.randomUUID(), idPrefix: sessionID };
  }

  get lineage(): HistoryLineage {
    return this.#lineage;
  }

  get historyRevision(): string {
    return this.#lineage.historyRevision;
  }

  get watchID(): WatchID | undefined {
    return this.#watchID;
  }

  /** The peer's saved history may be another one: it gets new IDs. */
  invalidate() {
    const historyRevision = crypto.randomUUID();
    this.#lineage = {
      historyRevision,
      idPrefix: `${this.sessionID}:${historyRevision}`,
    };
    this.#messages.length = 0;
    this.#turnSequence = 0;
    this.#emit({
      type: "transcript.invalid",
      sessionID: this.sessionID,
      reason: "gap",
      historyRevision,
    });
  }

  snapshot(): readonly MessageFact[] {
    return this.#messages.map(materialize);
  }

  watch(watchID: WatchID) {
    this.#watchID = watchID;
    for (const message of this.#messages) {
      for (const part of message.parts.values()) part.revision = 0;
    }
    this.#emit({
      type: "transcript.reset",
      sessionID: this.sessionID,
      watchID,
      messages: this.snapshot(),
      coverage: "complete",
      consistency: "cut",
      historyRevision: this.historyRevision,
    });
  }

  unwatch(watchID: WatchID) {
    if (this.#watchID === watchID) this.#watchID = undefined;
  }

  nextTurnID(): TurnID {
    return `${this.#lineage.idPrefix}:turn:${this.#turnSequence + 1}` as TurnID;
  }

  #begin() {
    this.#turn = this.nextTurnID();
    this.#turnSequence++;
    this.#current = undefined;
  }

  user(prompt: string) {
    this.#begin();
    const message = this.#message("user");
    const id = `${message.id}:part:0` as PartID;
    message.parts.set(id, {
      fact: { id, kind: "text", text: prompt },
      revision: 0,
      final: true,
    });
    this.#emit({
      type: "message.upsert",
      sessionID: this.sessionID,
      mode: "full",
      message: materialize(message),
    });
    return this.#turn!;
  }

  update(raw: unknown, replay: boolean): ToolPart | undefined {
    const update = parseJsonRecord(raw);
    const kind = update.sessionUpdate;
    const content = parseJsonRecord(update.content);
    if (kind === "user_message_chunk" && replay && content.type === "text") {
      if (this.#current?.role !== "user") {
        this.finish("completed");
        this.#begin();
      }
      this.#append("user", "text", text(content.text) ?? "");
    } else if (
      kind === "agent_message_chunk" || kind === "agent_thought_chunk"
    ) {
      if (content.type !== "text") return;
      this.#append(
        "assistant",
        kind === "agent_message_chunk" ? "text" : "reasoning",
        text(content.text) ?? "",
      );
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      return this.#tool(update, requiredText(update.toolCallId));
    } else if (kind === "plan") {
      const message = this.#message("assistant");
      const id = `${message.id}:plan` as PartID;
      const steps = rows(update.entries).flatMap((entry) =>
        typeof entry.content === "string"
          ? [{ title: entry.content, status: text(entry.status) ?? "pending" }]
          : []
      );
      this.#put(message, { id, kind: "plan", steps }, false);
    }
  }

  finish(outcome: "completed" | "failed" | "interrupted" | "refused") {
    const turnID = this.#turn;
    if (!turnID) return;
    for (const message of this.#messages) {
      if (message.turnID !== turnID) continue;
      for (const part of message.parts.values()) {
        if (part.final) continue;
        let fact = part.fact;
        if (
          fact.kind === "tool" &&
          (fact.status === "pending" || fact.status === "running")
        ) {
          const syntheticParent = fact.id.startsWith(`${message.id}:child:`);
          fact = {
            ...fact,
            status: outcome === "interrupted"
              ? "cancelled"
              : syntheticParent && outcome === "completed"
              ? "completed"
              : "failed",
          };
        }
        this.#put(message, fact, true);
      }
    }
    this.#current = undefined;
    this.#turn = undefined;
  }

  #message(role: Message["role"]): Message {
    if (!this.#turn) this.#begin();
    if (this.#current?.role === role) return this.#current;
    const order = this.#messages.length;
    const message: Message = {
      id: `${this.#lineage.idPrefix}:message:${order}` as MessageID,
      role,
      order,
      turnID: this.#turn!,
      parts: new Map(),
    };
    this.#messages.push(message);
    this.#current = message;
    this.#emit({
      type: "message.upsert",
      sessionID: this.sessionID,
      mode: "metadata",
      message: materialize(message),
    });
    return message;
  }

  #append(role: Message["role"], kind: "text" | "reasoning", fragment: string) {
    if (!fragment) return;
    const message = this.#message(role);
    const parts = [...message.parts.values()];
    let part = parts.at(-1);
    if (!part || part.fact.kind !== kind || part.final) {
      const ordinal = parts.filter(({ fact }) =>
        fact.kind === "text" || fact.kind === "reasoning"
      ).length;
      const id = `${message.id}:part:${ordinal}` as PartID;
      part = this.#put(message, { id, kind, text: "" }, false);
    }
    const fact = part.fact;
    if (fact.kind !== kind) throw new TypeError("Unexpected ACP chunk type");
    const baseRevision = part.revision;
    part.fact = { ...fact, text: fact.text + fragment };
    part.revision++;
    this.#emit({
      type: "part.delta",
      sessionID: this.sessionID,
      messageID: message.id,
      partID: fact.id,
      field: kind,
      baseRevision,
      revision: part.revision,
      offset: fact.text.length,
      text: fragment,
    });
  }

  #tool(update: Row, rawID: string): ToolPart {
    const message = this.#message("assistant");
    const id = `${message.id}:tool:${rawID}` as PartID;
    const previous = message.parts.get(id)?.fact;
    const child = childID(rawID, this.sessionID);
    const parentPartID = child
      ? `${message.id}:child:${child}` as PartID
      : undefined;
    if (parentPartID && !message.parts.has(parentPartID)) {
      this.#put(message, {
        id: parentPartID,
        kind: "tool",
        name: "Subagent",
        status: "running",
      }, false);
    }
    const part = toolFact(
      update,
      id,
      rawID,
      parentPartID,
      previous?.kind === "tool" ? previous : undefined,
    );
    this.#put(
      message,
      part,
      part.status !== "pending" && part.status !== "running",
    );
    return part;
  }

  #put(message: Message, fact: PartFact, final: boolean): Part {
    const previous = message.parts.get(fact.id);
    const revision = (previous?.revision ?? 0) + 1;
    const part = { fact, revision, final };
    message.parts.set(fact.id, part);
    const common = {
      sessionID: this.sessionID,
      messageID: message.id,
      revision,
      part: fact,
    };
    this.#emit(
      final
        ? { type: "part.final", ...common, partID: fact.id }
        : { type: "part.upsert", ...common },
    );
    return part;
  }

  #emit(event: AdapterEvent) {
    if (this.#watchID) this.#observe?.(event);
  }
}
