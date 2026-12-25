// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Options,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { DeliveryFact, SelectionFact } from "@otk/contract";
import { signInState, signInText } from "./account.ts";
import type { Task, Terminal } from "./activity.ts";
import {
  AdapterFailure,
  count,
  object,
  objects,
  type ObjectValue,
  text,
  unavailable,
} from "./failure.ts";
import { isUUID } from "./ids.ts";
import type { Changes, Conversation, Frame } from "./messages.ts";
import { CostMeter } from "./usage.ts";
import { chosen, type PromptContent, promptText } from "./prompt.ts";

export type LiveQuery =
  & AsyncIterable<unknown>
  & Pick<Query, "applyFlagSettings" | "close" | "interrupt" | "setModel">;

/** Timers of one live session; tests pass their own. */
export interface Timing {
  /** How long a stop may take before the process is ended instead. */
  stopms: number;
  /** How long a turn may take to end when OTK stops. */
  shutdownms: number;
  /** How often growing tool arguments are shown. */
  refreshms: number;
  /** How long output of a subagent is collected before it is read again. */
  agentms: number;
  after(ms: number, run: () => void): () => void;
}

export const systemTiming: Timing = {
  stopms: 15_000,
  shutdownms: 3_000,
  refreshms: 250,
  agentms: 1000,
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export interface LivePorts {
  now(): number;
  /** Transcript changes, in order. */
  publish(changes: Changes): void;
  /** Turn, tasks or outcome changed. */
  activity(): void;
  /** Nothing can be asked or answered any more. Called once. */
  ended(): void;
  /** A subagent started, worked or ended. */
  agent?(run: AgentRun): void;
  /** Every frame, before this session uses it. */
  observe?(frame: ObjectValue): void;
  /** The process is gone. It still writes its transcript after its last
   * message, so nobody else may touch the session before this. */
  exited(): Promise<void>;
  /** Whether a prompt is in the stored transcript. */
  stored(uuid: string): Promise<boolean>;
}

/** One run of a subagent. Without an end it is still running. */
export interface AgentRun {
  agent: string;
  title: string;
  at: number;
  end?: { at: number; outcome: Terminal["outcome"] };
}

type Admission = "queued" | "started";
interface Send {
  uuid: string;
  correlation: string;
  content: PromptContent;
  selection: SelectionFact;
  admitted: PromiseWithResolvers<Admission>;
  state?: Admission;
}

/** The prompts of one query. It stays open between turns. */
export class PromptQueue implements AsyncIterable<SDKUserMessage> {
  readonly #items: SDKUserMessage[] = [];
  #wake = Promise.withResolvers<void>();
  #ended = false;

  push(message: SDKUserMessage) {
    this.#items.push(message);
    this.#wake.resolve();
  }

  end() {
    this.#ended = true;
    this.#wake.resolve();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const next = this.#items.shift();
      if (next) yield next;
      else if (this.#ended) return;
      else {
        await this.#wake.promise;
        this.#wake = Promise.withResolvers<void>();
      }
    }
  }
}

/** One running `claude` that owns a session until it is closed. */
export class LiveSession {
  readonly #prompts = new PromptQueue();
  readonly #sends = new Map<string, Send>();
  readonly #done = Promise.withResolvers<void>();
  readonly #query: LiveQuery;
  readonly #agents = new Map<string, AgentRun>();
  readonly #cost: CostMeter;
  #announces = false;
  #signedOut = false;
  #replied = false;
  #tasks: Task[] = [];
  #turn?: { id: string; at: number };
  #retry?: { attempt: number; cause: string };
  #stopping?: () => void;
  #closing = false;
  #over = false;
  #refresh?: () => void;
  #turnEnded?: PromiseWithResolvers<void>;
  /** The prompt of a command that Claude Code stores after its effect. */
  #later?: () => void;
  #terminal?: Terminal;
  #problem?: string;

  constructor(
    readonly conversation: Conversation,
    private readonly ports: LivePorts,
    start: (prompt: PromptQueue) => LiveQuery,
    private selection: SelectionFact = {},
    private readonly timing: Timing = systemTiming,
    /** What the session had cost before, when that is known. */
    spent?: number,
  ) {
    this.#cost = new CostMeter(spent);
    this.#query = start(this.#prompts);
    void this.#pump();
  }

  get turn() {
    return this.#turn;
  }
  get tasks(): readonly Task[] {
    return this.#tasks;
  }
  get retry() {
    return this.#retry;
  }
  get terminal() {
    return this.#terminal;
  }
  /** Why the last turn failed, in words for the user. */
  get problem() {
    return this.#problem;
  }
  run(agent: string): AgentRun | undefined {
    return this.#agents.get(agent);
  }
  get current(): SelectionFact {
    return this.selection;
  }
  get query(): LiveQuery {
    return this.#query;
  }
  /** Resolves when the process and everything it held is gone. */
  get done(): Promise<void> {
    return this.#done.promise;
  }
  /** No turn, no background work and no prompt on its way. */
  get idle(): boolean {
    return !this.#turn && !this.#tasks.length && !this.#sends.size;
  }
  /** Ready for the next prompt; background work does not keep it waiting. */
  get settled(): boolean {
    return !this.#turn && !this.#sends.size;
  }
  pending(uuid: string): boolean {
    return this.#sends.has(uuid);
  }
  get over(): boolean {
    return this.#over || this.#closing;
  }

  selects(selection: SelectionFact | undefined): boolean {
    const next = chosen(selection), now = chosen(this.selection);
    return next.model !== undefined && next.model !== now.model ||
      next.effort !== undefined && next.effort !== now.effort;
  }

  async select(selection: SelectionFact | undefined) {
    if (!this.selects(selection)) return;
    const next = chosen(selection), now = chosen(this.selection);
    if (next.model !== undefined && next.model !== now.model) {
      await this.#query.setModel(next.model);
      this.selection = { ...this.selection, model: selection?.model };
    }
    if (next.effort !== undefined && next.effort !== now.effort) {
      await this.#query.applyFlagSettings({
        effortLevel: next.effort as NonNullable<Options["effort"]>,
      });
      this.selection = { ...this.selection, variant: next.effort };
    }
  }

  /** Hand over one prompt. It resolves with what Claude Code did with it. */
  async send(
    prompt: Pick<Send, "uuid" | "correlation" | "content">,
    steer = false,
  ): Promise<Admission> {
    if (this.over) throw unavailable("Claude Code has stopped.");
    const send: Send = {
      ...prompt,
      selection: this.selection,
      admitted: Promise.withResolvers<Admission>(),
    };
    this.#sends.set(send.uuid, send);
    this.#prompts.push({
      type: "user",
      message: { role: "user", content: send.content },
      parent_tool_use_id: null,
      uuid: send.uuid as SDKUserMessage["uuid"],
      ...(steer && { priority: "next" }),
    });
    return await send.admitted.promise;
  }

  /** Stop the turn. When Claude Code does not, its process is ended. */
  async stop() {
    if (!this.#turn && !this.#sends.size || this.#stopping || this.over) return;
    this.#stopping = this.timing.after(this.timing.stopms, () => {
      this.#problem =
        "Claude Code did not stop in time, so its process was ended.";
      this.kill();
    });
    try {
      await this.#query.interrupt();
    } catch {
      // The process ended meanwhile, or the deadline ends it.
    }
    if (!this.#turn && !this.#sends.size) this.#stopped();
  }

  #stopped() {
    this.#stopping?.();
    this.#stopping = undefined;
  }

  /** End an idle process after its own cleanup. */
  close(): Promise<void> {
    this.#closing = true;
    this.#prompts.end();
    return this.done;
  }

  kill(): Promise<void> {
    void this.close();
    this.#query.close();
    return this.done;
  }

  /** End the process although it may be working. Without the interrupt Claude
   * Code would take an open ask as refused and go on until it is killed. */
  async shutdown(): Promise<void> {
    if (this.#turn) {
      const ended = this.#turnEnded = Promise.withResolvers<void>();
      const clear = this.timing.after(this.timing.shutdownms, ended.resolve);
      this.#stopping ??= () => {};
      void this.#query.interrupt().catch(() => {});
      await ended.promise;
      clear();
    }
    await this.kill();
  }

  async #pump() {
    let failure: string | undefined;
    try {
      for await (const value of this.#query) {
        const frame = object(value);
        if (frame) this.#handle(frame);
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : undefined;
    }
    await this.#end(failure);
  }

  async #end(failure: string | undefined) {
    this.#over = true;
    if (this.#turn) {
      const wanted = this.#stopping !== undefined || this.#closing;
      if (!wanted) {
        this.#problem = failure ?? "Claude Code stopped during the turn.";
      }
      this.#finish(wanted ? "interrupted" : "failed", { interrupted: true });
    }
    this.#stopped();
    this.#refresh?.();
    this.#tasks = [];
    for (const agent of [...this.#agents.keys()]) {
      this.#agentEnded(agent, "interrupted");
    }
    const sends = [...this.#sends.values()];
    this.#sends.clear();
    this.ports.activity();
    this.ports.ended();
    await this.ports.exited();
    for (const send of sends) await this.#unanswered(send, failure);
    this.#done.resolve();
  }

  /** The process ended without saying what it did with a prompt. */
  async #unanswered(send: Send, failure: string | undefined) {
    let stored: boolean;
    try {
      stored = await this.ports.stored(send.uuid);
    } catch {
      send.admitted.reject(
        new AdapterFailure(
          "native.unknown",
          "Claude Code stopped before it confirmed the prompt.",
          "unknown",
        ),
      );
      return;
    }
    if (stored) send.admitted.resolve("started");
    else {
      send.admitted.reject(
        unavailable(
          failure ?? "Claude Code stopped before it took the prompt.",
        ),
      );
    }
  }

  #handle(frame: ObjectValue) {
    const now = this.ports.now();
    this.ports.observe?.(frame);
    for (const uuid of consumed(frame)) this.#started(uuid, now);
    this.#unannounced(frame, now);
    if (frame.type === "command_lifecycle") this.#lifecycle(frame, now);
    else if (frame.type === "result") this.#result(frame, now);
    else if (frame.type === "system") this.#system(frame, now);
    else if (frame.parent_tool_use_id != null) {
      const run = this.#agents.get(text(frame.agent_id) ?? "");
      if (run) this.ports.agent?.(run);
    } else {
      if (frame.type === "stream_event") {
        this.#begin(now);
        this.conversation.stream(frame.event, now);
      } else if (frame.type === "assistant" || frame.type === "user") {
        this.#begin(now, frame);
        if (frame.local_command_run) this.#later?.();
        if (frame.type === "assistant") {
          this.#replied = true;
          this.#signedOut = signInState(frame) === false;
        }
        this.conversation.apply(frame as unknown as Frame, now);
      }
    }
    this.#flush();
  }

  /** A `claude` that does not announce its prompts takes them in order: work
   * that begins is the answer to the oldest one. */
  #unannounced(frame: ObjectValue, now: number) {
    if (frame.type === "command_lifecycle") this.#announces = true;
    if (this.#announces || this.#turn || frame.parent_tool_use_id != null) {
      return;
    }
    const [oldest] = this.#sends.keys();
    if (
      oldest &&
      ["assistant", "result", "stream_event"].includes(text(frame.type) ?? "")
    ) this.#started(oldest, now);
  }

  #flush() {
    const changes = this.conversation.drain();
    if (changes) this.ports.publish(changes);
    if (this.#refresh || !this.conversation.streamingArguments) return;
    this.#refresh = this.timing.after(this.timing.refreshms, () => {
      this.#refresh = undefined;
      this.conversation.refresh();
      this.#flush();
    });
  }

  #lifecycle(frame: ObjectValue, now: number) {
    const uuid = text(frame.command_uuid), send = this.#sends.get(uuid ?? "");
    if (!uuid) return;
    if (frame.state === "queued" && send && !send.state) {
      if (!this.#turn) return;
      send.state = "queued";
      send.admitted.resolve("queued");
      this.#delivered(send, "queued");
    } else if (frame.state === "started" || frame.state === "completed") {
      this.#started(uuid, now);
    } else if (frame.state === "cancelled" && send) {
      this.#sends.delete(uuid);
      send.admitted.reject(
        new AdapterFailure("aborted", "The prompt was stopped before it ran."),
      );
    }
  }

  #started(uuid: string, now: number) {
    const send = this.#sends.get(uuid);
    if (!send) return;
    this.#sends.delete(uuid);
    const add = () => {
      this.#later = undefined;
      const { content, selection, correlation } = send;
      this.conversation.prompt(uuid, content, now, selection, correlation);
    };
    // Claude Code stores this command after the summary it asked for.
    if (/^\/compact\b/.test(promptText(send.content))) this.#later = add;
    else add();
    this.#begin(now, undefined, uuid);
    send.state = "started";
    send.admitted.resolve("started");
    this.#delivered(send, "started");
  }

  #delivered(send: Send, state: DeliveryFact["state"]) {
    this.#flush();
    this.ports.publish({
      delivered: [{ correlation: send.correlation, message: send.uuid, state }],
    });
  }

  /** Work can start without a prompt, when a background task reports back. */
  #begin(now: number, frame?: ObjectValue, id?: string) {
    this.#retryOver();
    if (this.#turn) return;
    // What follows a command or a stop is not work of its own.
    if (frame?.type === "user") return;
    this.#turn = { id: id ?? `turn:${crypto.randomUUID()}`, at: now };
    this.#terminal = undefined;
    this.#problem = undefined;
    this.#replied = false;
    this.ports.activity();
  }

  #retryOver() {
    if (!this.#retry) return;
    this.#retry = undefined;
    this.ports.activity();
  }

  #system(frame: ObjectValue, now: number) {
    switch (frame.subtype) {
      case "compact_boundary":
        this.conversation.apply(frame as unknown as Frame, now);
        break;
      case "background_tasks_changed":
        this.#tasks = backgroundTasks(frame);
        this.ports.activity();
        break;
      case "task_started":
        this.#agentStarted(frame, now);
        break;
      case "task_updated":
        this.#agentEnded(
          text(frame.task_id),
          taskOutcome(object(frame.patch)?.status),
        );
        break;
      case "task_notification":
        this.#agentEnded(text(frame.task_id), taskOutcome(frame.status));
        break;
      case "api_retry":
        this.#begin(now);
        this.#retry = {
          attempt: count(frame.attempt) ?? 1,
          cause: text(frame.error) ?? "The request failed.",
        };
        this.ports.activity();
    }
  }

  #agentStarted(frame: ObjectValue, now: number) {
    const agent = text(frame.task_id), call = text(frame.tool_use_id);
    if (!agent || frame.task_type !== "local_agent") return;
    const run = {
      agent,
      title: text(frame.description) || "Subagent",
      at: now,
    };
    this.#agents.set(agent, run);
    if (call) this.conversation.startedAgent(call, agent);
    this.ports.agent?.(run);
  }

  #agentEnded(agent: string | undefined, outcome?: Terminal["outcome"]) {
    const run = this.#agents.get(agent ?? "");
    if (!run || !outcome) return;
    this.#agents.delete(run.agent);
    this.ports.agent?.({ ...run, end: { at: this.ports.now(), outcome } });
  }

  #result(frame: ObjectValue, now: number) {
    const cost = this.#cost.take(count(frame.total_cost_usd));
    if (!this.#turn) return;
    if (cost !== undefined && this.#replied) this.conversation.charge(cost);
    const stopped = this.#stopping !== undefined ||
      /^aborted/.test(text(frame.terminal_reason) ?? "");
    const failed = frame.is_error === true && !stopped;
    if (failed) {
      this.#problem = this.#signedOut ? signInText : resultProblem(frame);
    }
    this.#finish(
      failed ? "failed" : stopped ? "interrupted" : "succeeded",
      { interrupted: stopped, at: now },
    );
    this.#stopped();
    this.ports.activity();
  }

  #finish(
    outcome: Terminal["outcome"],
    { interrupted, at = this.ports.now() }: {
      interrupted: boolean;
      at?: number;
    },
  ) {
    const turn = this.#turn;
    if (!turn) return;
    this.#later?.();
    this.#turn = undefined;
    this.#retry = undefined;
    this.#turnEnded?.resolve();
    this.#terminal = { at, runID: turn.id, outcome };
    this.conversation.finish({ interrupted, at });
    this.#flush();
  }
}

/** Undefined: the task goes on. */
export function taskOutcome(status: unknown): Terminal["outcome"] | undefined {
  switch (status) {
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "killed":
    case "stopped":
      return "interrupted";
  }
}

/** The prompts a frame says this turn has taken. */
function consumed(frame: ObjectValue): string[] {
  return Array.isArray(frame.user_message_uuids)
    ? frame.user_message_uuids.filter(isUUID)
    : [];
}

/** Tasks the user should see as work; housekeeping is left out. */
export function backgroundTasks(frame: ObjectValue): Task[] {
  return objects(frame.tasks).flatMap((task) => {
    const id = text(task.task_id);
    if (!id || task.ambient === true) return [];
    const agent = task.task_type === "local_agent";
    return [{
      id,
      kind: agent ? "execution" as const : "shell" as const,
      title: text(task.description) || "Background task",
      startedAt: count(task.start_time),
    }];
  });
}

export function resultProblem(frame: ObjectValue): string {
  const errors = Array.isArray(frame.errors)
    ? frame.errors.filter((error) => typeof error === "string")
    : [];
  return (text(frame.result) || errors.join("\n") || "Claude Code failed.")
    .slice(0, 1000);
}
