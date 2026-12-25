// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReportPort,
  SessionFact,
  SessionFailureFact,
  SessionID,
  StreamID,
  ToolCallFact,
  TranscriptReport,
} from "@otk/contract";
import {
  busyFact,
  endedFact,
  failureFact,
  historicalTerminal,
  idleFact,
  type Terminal,
} from "./activity.ts";
import type { ThreadHistory } from "./history.ts";
import { codexSessionID as ids } from "./ids.ts";
import { itemParts } from "./items.ts";
import { type Defer, LiveTurn } from "./live.ts";
import { turnMessages, type TurnView, turnView } from "./messages.ts";
import type { CodexPeer } from "./rpc.ts";
import { selectionFact, sessionFact } from "./sessions.ts";
import { tokenFact } from "./usage.ts";
import {
  expectObject,
  expectText,
  finite,
  list,
  object,
  type ObjectValue,
  text,
} from "./values.ts";

/** What this instance knows about one thread beyond native reads. */
export class ThreadRecord {
  /** The child that has this thread loaded and reports its events. */
  loaded?: CodexPeer;
  /** Created here and still without a prompt: in no native list. */
  fresh = false;
  sending = false;
  snapshotted = false;
  terminal?: Terminal;
  failure?: SessionFailureFact;
  /** The reply last announced as being written. */
  reply?: string;
  /** Followed turns by ID, oldest first. */
  readonly turns = new Map<string, LiveTurn>();

  constructor(readonly thread: string, public fact: SessionFact) {}

  get running(): LiveTurn | undefined {
    const last = [...this.turns.values()].at(-1);
    return last?.running ? last : undefined;
  }
}

type ThreadPorts = {
  report: ReportPort;
  history: ThreadHistory;
  now(): number;
  /** The native title and clocks may have changed. */
  stale(record: ThreadRecord): void;
  defer?: Defer;
};

/** Turns native notifications into reports. It never calls Codex itself. */
export class Threads {
  readonly records = new Map<string, ThreadRecord>();
  #stream?: StreamID;
  #revision = 0;

  constructor(private readonly ports: ThreadPorts) {}

  open(stream: StreamID) {
    this.#stream = stream;
  }

  close() {
    this.#stream = undefined;
    this.records.clear();
  }

  followed(thread: string): TurnView[] {
    return [...this.records.get(thread)?.turns.values() ?? []]
      .filter((turn) => turn.following).map((turn) => turn.view);
  }

  /** The tool call of an item that is being followed. */
  tool(thread: string, turn: string, item: string): ToolCallFact | undefined {
    const live = this.records.get(thread)?.turns.get(turn);
    const entry = live?.view.items.find(({ id }) => id === item);
    return entry && itemParts(turn, entry, false)[0]?.call;
  }

  /** Take over fresh native values, keeping what only this instance knows. */
  adopt(fact: SessionFact): SessionFact {
    const record = this.records.get(ids.decode(fact.id));
    if (!record) return fact;
    record.fact = { ...fact, selection: this.#selection(record, fact) };
    return this.#session(record);
  }

  add(fact: SessionFact): ThreadRecord {
    const thread = ids.decode(fact.id);
    const known = this.records.get(thread);
    if (known) {
      this.adopt(fact);
      return known;
    }
    const record = new ThreadRecord(thread, fact);
    this.records.set(thread, record);
    return record;
  }

  /** `thread/start`, `thread/resume` and `thread/fork` all answer like this. */
  load(peer: CodexPeer, value: unknown): ThreadRecord {
    const result = expectObject(value);
    const record = this.add(sessionFact(result.thread, false));
    record.loaded = peer;
    record.fact.selection = selectionFact(
      result.modelProvider,
      result.model,
      result.reasoningEffort,
    );
    return record;
  }

  remove(thread: string) {
    this.ports.history.forget(thread);
    this.records.delete(thread);
    if (!this.#stream) return;
    this.ports.report.sessions({
      stream: this.#stream,
      remove: [ids.encode(thread)],
    });
  }

  publish(record: ThreadRecord) {
    if (!this.#stream) return;
    this.ports.report.sessions({
      stream: this.#stream,
      upsert: [this.#session(record)],
    });
  }

  /** The newest page as the baseline for later changes. */
  snapshot(record: ThreadRecord, turns: readonly TurnView[], older: boolean) {
    if (record.snapshotted || !this.#stream) return;
    record.snapshotted = true;
    record.terminal ??= historicalTerminal(turns.at(-1));
    this.#transcript(record, {
      snapshot: {
        messages: turns.flatMap((turn) =>
          structuredClone(turnMessages(record.thread, turn))
        ),
        complete: !older,
      },
    });
  }

  /** A new child would lose nothing: no work, and no thread without a prompt. */
  get idle(): boolean {
    return [...this.records.values()].every((record) =>
      !record.running && !record.sending && !record.fresh
    );
  }

  /** The child is gone: what it was doing is over, and nothing can finish. */
  interrupted() {
    for (const record of [...this.records.values()]) {
      record.loaded = undefined;
      record.sending = false;
      for (const turn of [...record.turns.values()]) {
        if (turn.following) {
          this.#finish(record, turn, { status: "interrupted" });
        }
      }
      if (record.fresh) this.remove(record.thread);
    }
  }

  notification(peer: CodexPeer | undefined, method: string, raw: unknown) {
    const params = object(raw);
    if (!params) return;
    if (method === "thread/started") {
      const fact = sessionFact(params.thread, false);
      const known = this.records.has(ids.decode(fact.id));
      const record = this.add(fact);
      record.loaded = peer;
      // Our own threads are published by the call that made them.
      if (!known && fact.parentID) this.publish(record);
      return;
    }
    const thread = text(params.threadId);
    // Deleting a thread deletes its child threads, known here or not.
    if (method === "thread/deleted" && thread !== undefined) {
      this.remove(thread);
      return;
    }
    const record = thread === undefined ? undefined : this.records.get(thread);
    if (!record) return;
    if (method.startsWith("item/")) this.#item(record, method, params);
    else this.#thread(record, method, params);
  }

  #thread(record: ThreadRecord, method: string, params: ObjectValue) {
    const { fact } = record;
    switch (method) {
      case "turn/started":
        this.#begin(record, params.turn);
        break;
      case "turn/completed": {
        const native = expectObject(params.turn);
        const turn = record.turns.get(expectText(native.id));
        if (turn?.running) this.#finish(record, turn, native);
        break;
      }
      case "turn/plan/updated":
        this.#transcript(record, {
          state: {
            todos: list(params.plan).map((step) => {
              const row = object(step), status = text(row?.status);
              return {
                content: text(row?.step) ?? "",
                status: status === "inProgress"
                  ? "in_progress"
                  : status ?? "pending",
              };
            }),
          },
        });
        break;
      case "thread/tokenUsage/updated": {
        const tokens = tokenFact(object(params.tokenUsage)?.last);
        const turn = record.turns.get(text(params.turnId) ?? "");
        if (tokens && turn) turn.tokens(tokens);
        break;
      }
      case "thread/settings/updated": {
        const settings = object(params.threadSettings);
        fact.selection = selectionFact(
          settings?.modelProvider,
          settings?.model,
          settings?.effort,
        );
        this.#transcript(record, { state: { selection: fact.selection } });
        break;
      }
      case "thread/name/updated":
        this.ports.stale(record);
        break;
      case "thread/archived":
      case "thread/unarchived":
        fact.archived = method === "thread/archived";
        this.publish(record);
        break;
      case "thread/closed":
        record.loaded = undefined;
        break;
      case "thread/status/changed":
        // A refused delete unloads its thread without closing it.
        if (object(params.status)?.type === "notLoaded") {
          record.loaded = undefined;
        }
        break;
      case "thread/reverted":
        record.turns.clear();
        this.#transcript(record, { invalid: {} });
        break;
    }
  }

  #item(record: ThreadRecord, method: string, params: ObjectValue) {
    const turn = record.turns.get(text(params.turnId) ?? "");
    if (!turn) return;
    const item = text(params.itemId) ?? "", delta = text(params.delta) ?? "";
    switch (method) {
      case "item/started":
        turn.itemStarted(params.item, finite(params.startedAtMs));
        this.#announceReply(record, turn);
        break;
      case "item/completed":
        turn.itemCompleted(params.item, finite(params.completedAtMs));
        this.#announceReply(record, turn);
        if (object(params.item)?.type === "userMessage" && record.fresh) {
          // Codex now lists the thread and titles it after this prompt.
          record.fresh = false;
          this.ports.stale(record);
        }
        this.#drop(record);
        break;
      case "item/agentMessage/delta":
      case "item/plan/delta":
        turn.textDelta(item, delta);
        break;
      case "item/reasoning/summaryTextDelta":
        turn.reasoningDelta(
          item,
          "summary",
          finite(params.summaryIndex) ?? 0,
          delta,
        );
        break;
      case "item/reasoning/textDelta":
        turn.reasoningDelta(
          item,
          "content",
          finite(params.contentIndex) ?? 0,
          delta,
        );
        break;
      case "item/commandExecution/outputDelta":
        turn.outputDelta(item, delta);
        break;
      case "item/fileChange/patchUpdated":
        turn.itemChanged(item, { changes: params.changes });
        break;
    }
  }

  #begin(record: ThreadRecord, value: unknown) {
    const native = expectObject(value), id = expectText(native.id);
    if (record.turns.has(id)) return;
    const position = this.ports.history.order(record.thread).append(id);
    const view = turnView({ ...native, status: "inProgress" }, position)!;
    view.startedAt ??= this.ports.now();
    view.selection = record.fact.selection;
    const turn = new LiveTurn(
      record.thread,
      view,
      (facts) => this.#transcript(record, facts),
      this.ports.defer,
    );
    record.turns.set(id, turn);
    record.reply = undefined;
    if (record.failure?.observations.length) this.#fail(record);
    record.fact.updated = Math.max(
      record.fact.updated ?? 0,
      this.ports.now(),
    );
    turn.publish();
    this.publish(record);
  }

  #announceReply(record: ThreadRecord, turn: LiveTurn) {
    const { reply } = turn;
    if (!turn.running || !reply || reply === record.reply || !this.#stream) {
      return;
    }
    record.reply = reply;
    this.ports.report.sessions({
      stream: this.#stream,
      activity: [
        busyFact(record.fact.id, record.fact.title ?? "", turn.view, reply),
      ],
    });
  }

  #finish(record: ThreadRecord, turn: LiveTurn, native: ObjectValue) {
    const now = this.ports.now(), { running } = turn;
    turn.finish(native, now);
    this.#drop(record);
    // A background command that ended with its child settles only its part.
    if (!running) return;
    const { status, error, id } = turn.view;
    if (status === "inProgress") return;
    record.terminal = { at: now, runID: turn.prompt ?? id, status, live: true };
    record.fact.updated = Math.max(record.fact.updated ?? 0, now);
    const cause = status === "failed"
      ? error ?? "Codex could not finish this turn."
      : undefined;
    if (cause !== undefined) this.#fail(record, cause);
    if (this.#stream) {
      this.ports.report.sessions({
        stream: this.#stream,
        activity: [
          endedFact(record.fact.id, record.terminal, turn.reply, cause),
        ],
      });
    }
    this.publish(record);
  }

  /** Forget turns that native history now serves completely. */
  #drop(record: ThreadRecord) {
    for (const [id, turn] of record.turns) {
      if (!turn.following) record.turns.delete(id);
    }
  }

  #fail(record: ThreadRecord, message?: string) {
    this.#revision = Math.max(this.ports.now(), this.#revision + 1);
    record.failure = failureFact(this.#revision, message);
    this.#transcript(record, { state: { failure: record.failure } });
  }

  #selection(record: ThreadRecord, fact: SessionFact) {
    return record.loaded ? record.fact.selection : fact.selection;
  }

  #session(record: ThreadRecord): SessionFact {
    const { fact, running, failure } = record;
    return {
      ...fact,
      ...(failure && { failure }),
      activity: running
        ? busyFact(fact.id, fact.title ?? "", running.view, record.reply)
        : idleFact(fact.id, record.terminal),
      activityAuthority: "current",
    };
  }

  #transcript(
    record: ThreadRecord,
    facts: Omit<TranscriptReport, "stream" | "session">,
  ) {
    if (!this.#stream) return;
    const session: SessionID = record.fact.id;
    this.ports.report.transcript({ stream: this.#stream, session, ...facts });
  }
}
