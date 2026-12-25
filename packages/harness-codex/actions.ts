// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  SessionFact,
  SessionID,
  SessionsActionsCapability,
  SessionsArchiveInput,
  SessionsForkInput,
  SessionsRenameInput,
} from "@otk/contract";
import type { Conversation } from "./conversation.ts";
import {
  AdapterFailure,
  isForked,
  isThreadMissing,
  nativeFailure,
} from "./failure.ts";
import type { ThreadHistory } from "./history.ts";
import { turnMessages, type TurnView } from "./messages.ts";
import type { CodexPeer } from "./rpc.ts";
import type { ThreadRecord, Threads } from "./threads.ts";
import type { ObjectValue } from "./values.ts";

type ActionPorts = {
  threads: Threads;
  history: ThreadHistory;
  conversation: Conversation;
  ready(signal: AbortSignal): Promise<CodexPeer>;
};

/** Codex forks after whole turns, so only a turn's last message is a point it
 * can fork at. */
export function forkTurn(
  thread: string,
  turn: TurnView,
  through: string,
): string {
  if (
    turn.status === "inProgress" ||
    turnMessages(thread, turn).at(-1)?.id !== through
  ) {
    throw new AdapterFailure(
      "unsupported",
      "Codex can fork only after a finished turn.",
    );
  }
  return turn.id;
}

/** Changes to a whole session. Only compacting has to load its thread. */
export class Actions implements SessionsActionsCapability {
  constructor(private readonly ports: ActionPorts) {}

  rename = async ({ id, title }: SessionsRenameInput, call: Call) => {
    const { record } = await this.#act(id, call, "thread/name/set", {
      name: title,
    });
    record.fact.title = title;
    return { session: this.#changed(record) };
  };

  remove = async ({ id }: { id: SessionID }, call: Call) => {
    const { record } = await this.#act(id, call, "thread/delete", {}, {
      refused(error) {
        if (isForked(error)) {
          throw new AdapterFailure(
            "session.forked",
            "Codex keeps this session because a fork still uses its history. Delete the fork first.",
          );
        }
        // Somebody else deleted it, which is what was asked for.
        if (!isThreadMissing(error)) throw nativeFailure(error, true);
      },
    });
    this.ports.threads.remove(record.thread);
    return {};
  };

  fork = async ({ id, through }: SessionsForkInput, call: Call) => {
    const { conversation, history, threads } = this.ports;
    const record = await conversation.record(id, call.signal);
    if (record.fresh) {
      throw new AdapterFailure(
        "unsupported",
        "This session has nothing to fork yet.",
      );
    }
    let lastTurnId: string | undefined;
    if (through !== undefined) {
      const turn = await history.turnOf(record.thread, through, call.signal);
      if (!turn) {
        throw new AdapterFailure(
          "params",
          "That message is no longer in this session.",
        );
      }
      lastTurnId = forkTurn(record.thread, turn, through);
    }
    const { peer, result } = await this.#act(id, call, "thread/fork", {
      excludeTurns: true,
      ...(lastTurnId && { lastTurnId }),
    });
    return { session: this.#changed(threads.load(peer, result)) };
  };

  /** Settles when Codex started; the compaction itself is a turn. */
  compact = async ({ id }: { id: SessionID }, call: Call) => {
    const { conversation } = this.ports;
    const record = await conversation.record(id, call.signal);
    // Codex would drop the running turn to compact.
    this.#idle(record, "compact it");
    const peer = await this.ports.ready(call.signal);
    await conversation.loaded(record, peer, call.signal);
    this.#idle(record, "compact it");
    await this.#act(id, call, "thread/compact/start", {});
    return {};
  };

  archive = async ({ id, archived }: SessionsArchiveInput, call: Call) => {
    const { conversation } = this.ports;
    const target = await conversation.record(id, call.signal);
    // Codex unloads an archived thread, and its running turn with it.
    if (archived) this.#idle(target, "archive it");
    const { record } = await this.#act(
      id,
      call,
      archived ? "thread/archive" : "thread/unarchive",
      {},
    );
    record.fact.archived = archived;
    if (archived) record.loaded = undefined;
    return { session: this.#changed(record) };
  };

  #idle(record: ThreadRecord, action: string) {
    if (record.running || record.sending) {
      throw new AdapterFailure(
        "native-busy",
        `Codex is working in this session. Wait or stop it, then ${action}.`,
      );
    }
  }

  #changed(record: ThreadRecord): SessionFact {
    this.ports.threads.publish(record);
    return this.ports.threads.adopt(record.fact);
  }

  async #act(
    id: SessionID,
    call: Call,
    method: string,
    params: ObjectValue,
    { refused }: { refused?: (error: unknown) => void } = {},
  ) {
    const { conversation } = this.ports;
    const record = await conversation.record(id, call.signal);
    const peer = await this.ports.ready(call.signal);
    let result: unknown;
    try {
      result = await conversation.effect(peer, method, {
        threadId: record.thread,
        ...params,
      }, call);
    } catch (error) {
      if (refused) refused(error);
      else throw nativeFailure(error, true);
    }
    return { record, peer, result };
  }
}
