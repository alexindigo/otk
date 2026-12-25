// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  MessageFact,
  PromptAbortInput,
  PromptAbortResult,
  PromptBlocked,
  PromptCheckSubmissionResult,
  PromptFindSubmissionInput,
  PromptPartInput,
  PromptReceipt,
  PromptSendInput,
  SessionCreateInput,
  SessionFact,
  SessionID,
  SubmissionFact,
} from "@otk/contract";
import {
  AdapterFailure,
  isArchived,
  isTurnOver,
  nativeFailure,
} from "./failure.ts";
import type { ThreadHistory } from "./history.ts";
import { codexSessionID as ids } from "./ids.ts";
import { linkUnavailable } from "./link.ts";
import { promptInput, selectionChange } from "./prompts.ts";
import { CodexError, type CodexPeer } from "./rpc.ts";
import type { ThreadRecord, Threads } from "./threads.ts";
import { type ObjectValue, text } from "./values.ts";
import { joined } from "./work.ts";

type ConversationPorts = {
  threads: Threads;
  history: ThreadHistory;
  ready(signal: AbortSignal): Promise<CodexPeer>;
  /** The child that is running now, if any. */
  peer(): CodexPeer | undefined;
  /** Ends with the instance or the request budget, never with a caller. */
  budget(): AbortSignal;
  session(id: SessionID, signal: AbortSignal): Promise<SessionFact>;
  /** Attachments of an earlier prompt, as if they were attached again. */
  restored(
    parts: readonly PromptPartInput[],
    signal: AbortSignal,
  ): Promise<PromptPartInput[]>;
};

function blocked(
  correlation: string,
  blocker: PromptBlocked["blocker"],
): PromptBlocked {
  return { correlation, state: "blocked", blocker };
}

/** Everything a person does to a thread that makes Codex act. */
export class Conversation {
  /** Prompts whose fate the child running then has not told us. */
  readonly #unsettled = new Map<string, CodexPeer>();

  constructor(private readonly ports: ConversationPorts) {}

  /** Run one native effect. Once sent it goes on without its caller. */
  async effect(
    peer: CodexPeer,
    method: string,
    params: ObjectValue,
    { signal, operation }: Call,
  ): Promise<unknown> {
    await operation?.beforeEffect();
    signal.throwIfAborted();
    if (this.ports.peer() !== peer) throw linkUnavailable();
    return await joined(
      peer.call(method, params, this.ports.budget()),
      signal,
    );
  }

  async record(id: SessionID, signal: AbortSignal): Promise<ThreadRecord> {
    const known = this.ports.threads.records.get(ids.decode(id));
    return known ??
      this.ports.threads.add(await this.ports.session(id, signal));
  }

  /** Have the running child load a thread, as every turn needs. */
  async loaded(
    record: ThreadRecord,
    peer: CodexPeer,
    signal: AbortSignal,
  ): Promise<void> {
    if (record.loaded === peer) return;
    // Count the finished turns first: resuming may start one.
    await this.ports.history.refresh(record.thread, signal);
    try {
      const result = await peer.call("thread/resume", {
        threadId: record.thread,
        excludeTurns: true,
      }, AbortSignal.any([signal, this.ports.budget()]));
      this.ports.threads.load(peer, result);
    } catch (error) {
      signal.throwIfAborted();
      if (isArchived(error)) {
        throw new AdapterFailure(
          "session.archived",
          "Unarchive this session to continue it.",
        );
      }
      throw nativeFailure(error, false);
    }
  }

  async create(input: SessionCreateInput, call: Call): Promise<SessionFact> {
    const { workspace, model, title } = input;
    if (input.parentID) {
      throw new AdapterFailure(
        "unsupported",
        "Codex starts its own child sessions.",
      );
    }
    if (workspace.kind !== "directory" || !workspace.path) {
      throw new AdapterFailure("params", "A session directory is required.");
    }
    const { threads } = this.ports;
    const peer = await this.ports.ready(call.signal);
    let record: ThreadRecord;
    try {
      record = threads.load(
        peer,
        await this.effect(peer, "thread/start", {
          cwd: workspace.path,
          ...(model && { model: model.model }),
          ...(model?.provider && { modelProvider: model.provider }),
        }, call),
      );
    } catch (error) {
      throw nativeFailure(error, true);
    }
    record.fresh = true;
    if (title) {
      // The session exists either way; a missing name is not a failed create.
      const named = await peer.call(
        "thread/name/set",
        { threadId: record.thread, name: title },
        this.ports.budget(),
      ).then(() => true, () => false);
      if (named) record.fact.title = title;
    }
    threads.publish(record);
    return threads.adopt(record.fact);
  }

  async send(
    input: PromptSendInput,
    call: Call,
  ): Promise<PromptReceipt | PromptBlocked> {
    const { correlation, delivery, mode } = input;
    if (mode !== undefined && mode !== "normal") {
      throw new AdapterFailure(
        "unsupported",
        "Codex has no shell prompts.",
      );
    }
    const content = promptInput(
      await this.ports.restored(input.parts, call.signal),
    );
    const peer = await this.ports.ready(call.signal);
    const record = await this.record(input.id, call.signal);
    if (record.sending) return blocked(correlation, "native-busy");
    record.sending = true;
    try {
      const { running } = record;
      if (running && delivery !== "steer") {
        return blocked(correlation, "native-busy");
      }
      await this.loaded(record, peer, call.signal);
      const change = selectionChange(input, record.fact.selection ?? {});
      const message = {
        threadId: record.thread,
        clientUserMessageId: correlation,
        input: content,
      };
      if (delivery === "steer") {
        const turn = record.running;
        if (turn) {
          if (Object.keys(change).length) {
            return blocked(correlation, "selection-needs-idle");
          }
          const steered = await this.#submit(
            peer,
            "turn/steer",
            { ...message, expectedTurnId: turn.view.id },
            correlation,
            call,
          );
          if (steered) {
            return { correlation, message: correlation, state: "started" };
          }
        }
        // The turn ended first, so this prompt starts the next one.
      } else if (record.running) return blocked(correlation, "native-busy");
      await this.#submit(
        peer,
        "turn/start",
        { ...message, ...change },
        correlation,
        call,
      );
      return { correlation, message: correlation, state: "started" };
    } finally {
      record.sending = false;
    }
  }

  /** False: the steered turn was already over and nothing was sent. */
  async #submit(
    peer: CodexPeer,
    method: "turn/start" | "turn/steer",
    params: ObjectValue,
    correlation: string,
    call: Call,
  ): Promise<boolean> {
    await call.operation?.beforeEffect();
    call.signal.throwIfAborted();
    if (this.ports.peer() !== peer) throw linkUnavailable();
    this.#unsettled.set(correlation, peer);
    const sent = peer.call(method, params, this.ports.budget()).then(
      () => {
        this.#unsettled.delete(correlation);
        return true;
      },
      (error) => {
        // Only an answer settles it; a lost connection does not.
        if (error instanceof CodexError) this.#unsettled.delete(correlation);
        if (method === "turn/steer" && isTurnOver(error)) return false;
        throw nativeFailure(error, true);
      },
    );
    try {
      return await joined(sent, call.signal);
    } catch (error) {
      throw nativeFailure(error, true);
    }
  }

  async abort(
    { id }: PromptAbortInput,
    call: Call,
  ): Promise<PromptAbortResult> {
    const record = this.ports.threads.records.get(ids.decode(id));
    const peer = this.ports.peer(), turn = record?.running;
    if (!record || !turn || !peer) return {};
    try {
      await this.effect(peer, "turn/interrupt", {
        threadId: record.thread,
        turnId: turn.view.id,
      }, call);
    } catch (error) {
      if (!isTurnOver(error)) throw nativeFailure(error, true);
    }
    return {};
  }

  async #submitted(
    { id, correlation }: PromptFindSubmissionInput,
    signal: AbortSignal,
  ): Promise<SubmissionFact | undefined> {
    const found: MessageFact | undefined = await this.ports.history.find(
      id,
      correlation,
      signal,
    );
    return found && { correlation, message: found.id, state: "started" };
  }

  async find(input: PromptFindSubmissionInput, { signal }: Call) {
    return { receipt: await this.#submitted(input, signal) };
  }

  /** Absent is claimed only after Codex answered or the child is gone. */
  async check(
    input: PromptFindSubmissionInput,
    { signal }: Call,
  ): Promise<PromptCheckSubmissionResult> {
    const receipt = await this.#submitted(input, signal);
    if (receipt) {
      this.#unsettled.delete(input.correlation);
      return { state: "present", receipt };
    }
    const waiting = this.#unsettled.get(input.correlation);
    if (waiting && waiting === this.ports.peer()) {
      return { state: "unavailable" };
    }
    return { state: "absent" };
  }

  /** Give OTK a baseline of an open session without loading the thread. */
  async hold(id: SessionID, signal: AbortSignal): Promise<void> {
    if (!ids.is(id)) return;
    const { threads, history } = this.ports;
    const record = await this.record(id, signal);
    if (!record.snapshotted) {
      const page = await history.turns(record.thread, undefined, signal);
      threads.snapshot(record, page.turns, text(page.older) !== undefined);
    }
    threads.publish(record);
  }
}
