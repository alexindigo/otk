// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  MessagesListInput,
  PipeResult,
  ReportPort,
  SessionFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import {
  AdapterFailure,
  agentCapabilities,
  initialize,
  isProviderAuthError,
  isSessionNotFoundError,
  nativeFailure,
  object,
} from "./acp.ts";
import { type ConfigCatalog, selection } from "./catalogs.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import { AcpError, type AcpHandler, AcpPeer } from "./rpc.ts";
import { Transcript } from "./transcript.ts";
import { joined } from "./work.ts";

export type HistoryRecord = {
  value: SessionFact;
  config?: ConfigCatalog;
  loaded?: AcpPeer;
  turn?: Transcript;
  historyCount?: number;
  snapshot?: { stream: StreamID; epoch: number; task: Promise<void> };
  fresh?: boolean;
  persisted?: boolean;
};

type HistoryPorts = {
  report: ReportPort;
  state(): {
    stream?: StreamID;
    peer?: AcpPeer;
    load?: boolean;
    generation: string;
  };
  active(): AcpPeer;
  record(id: SessionID, signal: AbortSignal): Promise<HistoryRecord>;
  pipe(signal: AbortSignal): Promise<PipeResult>;
  signal(signal: AbortSignal, finite: boolean): AbortSignal;
  requestSignal(method: string, signal?: AbortSignal): AbortSignal;
  diagnostics(signal: AbortSignal): Pick<AcpHandler, "stray" | "dropped">;
  read(
    peer: AcpPeer,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
  setup(value: SessionFact): unknown;
  setCatalog(record: HistoryRecord, raw: unknown): void;
  recoverAuth(): void;
  authUnavailable(): void;
};

function userMessageText(message: MessageFact): string | undefined {
  let text = "";
  for (const part of message.parts) {
    if (part.kind === "text") text += part.text ?? "";
  }
  return text || undefined;
}

function isDuplicateSyntheticUser(
  replayed: MessageFact | undefined,
  live: MessageFact | undefined,
): boolean {
  if (
    replayed?.role !== "user" || live?.role !== "user" ||
    !/^acp:(?:\d+:user|user:.+)$/.test(replayed.id) ||
    replayed.parts.some((part) => part.kind !== "text")
  ) return false;
  const text = userMessageText(replayed);
  return text !== undefined && text === userMessageText(live);
}

export function mergeLiveTurnHistory(
  replayed: readonly MessageFact[],
  live: readonly MessageFact[],
): MessageFact[] {
  const history = isDuplicateSyntheticUser(replayed.at(-1), live[0])
    ? replayed.slice(0, -1)
    : replayed;
  const seen = new Set(history.map(function messageID(message) {
    return message.id;
  }));
  return [
    ...history,
    ...live.filter(function newMessage(message) {
      return !seen.has(message.id);
    }),
  ];
}

export function assignHistoryOrder(
  messages: readonly MessageFact[],
): MessageFact[] {
  return messages.map((message, sourceOrder) => ({ ...message, sourceOrder }));
}

export class SessionHistory {
  readonly #snapshotted = new Set<SessionID>();
  #epoch = 0;

  constructor(private readonly ports: HistoryPorts) {}

  reset() {
    this.#epoch++;
    this.#snapshotted.clear();
  }

  async ensureSnapshot(
    record: HistoryRecord,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const { id } = record.value, { stream, load } = this.ports.state();
    if (!stream || this.#snapshotted.has(id) || !load) return;
    const epoch = this.#epoch, active = record.snapshot;
    if (active && active.epoch === epoch && active.stream === stream) {
      return await joined(active.task, signal);
    }
    if (active) {
      // Its report is fenced off; load again once it has released the record.
      await joined(active.task.catch(() => {}), signal);
      return await this.ensureSnapshot(record, signal);
    }
    const task = this.#history(
      record,
      this.ports.requestSignal("session/load"),
    ).then((messages) => {
      if (this.ports.state().stream !== stream || this.#epoch !== epoch) return;
      this.ports.report.transcript({
        stream,
        session: id,
        snapshot: { messages, complete: true },
      });
      this.#snapshotted.add(id);
    }).finally(() => {
      if (record.snapshot?.task === task) record.snapshot = undefined;
    });
    record.snapshot = { stream, epoch, task };
    await joined(task, signal);
  }

  async listMessages({ id, before }: MessagesListInput, signal: AbortSignal) {
    this.ports.active();
    const messages = await this.#history(
      await this.ports.record(id, signal),
      signal,
    );
    const end = before === undefined ? messages.length : Number(before);
    if (!Number.isSafeInteger(end) || end < 0 || end > messages.length) {
      throw new AdapterFailure("params", "Invalid ACP history cursor");
    }
    const start = Math.max(0, end - 10);
    return {
      items: messages.slice(start, end),
      older: start ? String(start) : undefined,
    };
  }

  #ordered(record: HistoryRecord, messages: readonly MessageFact[]) {
    const ordered = assignHistoryOrder(messages);
    // A replay can finish after a live turn has already advanced the count.
    record.historyCount = Math.max(record.historyCount ?? 0, ordered.length);
    return ordered;
  }

  async #history(
    record: HistoryRecord,
    signal: AbortSignal,
  ): Promise<MessageFact[]> {
    const ports = this.ports;
    signal.throwIfAborted();
    if (record.turn && !record.persisted) {
      return this.#ordered(record, record.turn.snapshot());
    }
    const { load, peer: live, generation } = ports.state();
    if (!load) {
      throw new AdapterFailure(
        "unsupported",
        "ACP history replay is unavailable",
      );
    }
    if (record.fresh && record.loaded === live) {
      return this.#ordered(record, []);
    }
    const lifetime = new AbortController(),
      channel = ports.signal(AbortSignal.any([signal, lifetime.signal]), false);
    const id = record.value.id, native = ids.decode(id);
    const replay = new Transcript(id, ports.report);
    const run = await ports.pipe(channel);
    const peer = new AcpPeer(run.stdout, run.stdin, {
      ...ports.diagnostics(channel),
      notification(method, params) {
        const row = object(params);
        if (method === "session/update" && row?.sessionId === native) {
          replay.update(row.update, selection(record.config), 0);
        }
      },
      request() {
        return Promise.reject(new AcpError(-32601));
      },
    });
    try {
      agentCapabilities(
        await ports.read(peer, "initialize", initialize, signal),
      );
      let raw: unknown;
      try {
        raw = await peer.call(
          "session/load",
          ports.setup(record.value),
          ports.requestSignal("session/load", signal),
        );
        ports.recoverAuth();
      } catch (error) {
        signal.throwIfAborted();
        if (
          isSessionNotFoundError(error) &&
          record.loaded === ports.state().peer && !record.persisted
        ) {
          if (generation !== ports.state().generation) {
            throw new AdapterFailure(
              "native.unavailable",
              "ACP history changed generation",
              "unavailable",
            );
          }
          return this.#ordered(record, []);
        }
        if (isProviderAuthError(error)) ports.authUnavailable();
        throw nativeFailure(error, false);
      }
      record.fresh = false;
      record.persisted = true;
      if (!record.config) ports.setCatalog(record, raw);
      replay.end();
      if (generation !== ports.state().generation) {
        throw new AdapterFailure(
          "native.unavailable",
          "ACP history changed generation",
          "unavailable",
        );
      }
      const merged = record.turn
        ? mergeLiveTurnHistory(replay.messages, record.turn.snapshot())
        : replay.messages;
      return this.#ordered(record, merged);
    } finally {
      lifetime.abort();
      await peer.close();
    }
  }
}
