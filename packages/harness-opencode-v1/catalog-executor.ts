// SPDX-License-Identifier: LGPL-3.0-only
import { DigestScheduler } from "./digest-scheduler.ts";
import type { ServingReaders, ServingReads } from "./native-reads.ts";
import type { Files } from "@otk/contract";
import type { DigestPolicy } from "./native-policies.ts";
import type { NativeReadLane, NativeReadPriority } from "./readiness.ts";
import { ReadAdmission } from "./read-admission.ts";
import { Client } from "./client.ts";
import {
  harnessDb,
  type OpencodeV1AdapterConfig,
  type OpencodeV1Config,
} from "./config.ts";
import { HistoryDatabase } from "./history.ts";
import { catalogReaders } from "./catalog-reads.ts";
import { Messages } from "./messages.ts";
import type { PrefetchPage } from "./message-prefetch.ts";
import { messageOutput } from "./message-clock.ts";
import { SessionLists } from "./session-lists.ts";
import type { Session } from "./types.ts";

/** Models have separate native capacity and never borrow digest idle slots. */
export const opencodeV1IsolatedModelRead = "catalog.models";

export interface CatalogReadOptions {
  owner: string;
  priority: NativeReadPriority;
  signal?: AbortSignal;
  optional?: boolean;
  /** A consumer can promote an already parked speculative read. */
  warm?: AbortSignal;
}

/** Standalone integrations inject the same scheduler policy; no derived DB is needed. */
export class CatalogExecutor {
  #scheduler?: DigestScheduler;
  #owners = new Map<string, Set<AbortController>>();
  #pump?: Promise<void>;
  #wake = false;
  constructor(
    readonly cfg: OpencodeV1Config & Pick<OpencodeV1AdapterConfig, "context">,
    readonly policy: DigestPolicy,
    readonly concurrency: number,
    readonly statconcurrency: number,
    readonly fetcher = fetch,
    readonly directory: (id: string) => string | undefined = () => undefined,
    readonly nativeClock?: (
      session: string,
      message: string,
      directory: string,
    ) => { lastOutput: number | null } | undefined,
    readonly files?: () => Files | undefined,
  ) {}
  #start(): DigestScheduler {
    if (!this.#scheduler) {
      const scheduler = new DigestScheduler(this.policy, {
        freeMemory: () => Deno.systemMemoryInfo().available,
        sleep: (ms, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", abort);
              resolve();
            }, ms);
            const abort = () => {
              clearTimeout(timer);
              reject(signal.reason);
            };
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          }),
        wake: () => this.#kick(),
      });
      this.#scheduler = scheduler;
    }
    return this.#scheduler;
  }
  #kick(): void {
    this.#wake = true;
    if (this.#pump) return;
    this.#pump = Promise.resolve().then(async () => {
      do {
        this.#wake = false;
        while (await this.#scheduler?.tick()) {
          /* one bounded scheduler turn */
        }
      } while (this.#wake);
    }).finally(() => {
      this.#pump = undefined;
      if (this.#wake) this.#kick();
    });
  }
  #admission?: ReadAdmission;
  #metadata?: ReadAdmission;
  #history?: HistoryDatabase;
  #lists?: SessionLists;
  requested(): void {
    this.#start().requested();
  }
  async #readClock(
    client: Client,
    session: string,
    message: string,
    signal: AbortSignal,
  ): Promise<{ lastOutput: number | null }> {
    const directory = this.directory(session);
    const read = this.nativeClock;
    if (directory && read) {
      const known = await client.readiness.run(
        signal,
        () => Promise.resolve(read(session, message, directory)),
        "interactive",
      );
      if (known) return known;
    }
    const value = await new Messages(client, this.directory).get(
      session,
      message,
      signal,
    );
    return messageOutput(value.parts);
  }
  clock(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<{ lastOutput: number | null }> {
    return this.read("message.clock", { sessionID, messageID }, {
      owner: JSON.stringify([
        "message.clock",
        sessionID,
        messageID,
        crypto.randomUUID(),
      ]),
      priority: "visible",
      signal,
    });
  }
  prefetch(
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<PrefetchPage>,
  ): Promise<PrefetchPage> {
    return this.#start().execute(
      function speculativePage(owned, turn) {
        return turn.join(read(owned));
      },
      signal,
      "background",
      false,
      false,
      true,
    );
  }
  #readAdmission(): ReadAdmission {
    return this.#admission ??= new ReadAdmission(
      undefined,
      this.concurrency,
    );
  }
  /** Serving reads borrow the same permission and joined preemption owner. */
  async admission(
    signal: AbortSignal,
    lane: NativeReadLane,
  ): Promise<() => void> {
    const hosted = this.cfg.context?.admission;
    if (!hosted) {
      return await this.#readAdmission().acquire(signal, true, undefined, lane);
    }
    const permit = await hosted.acquire({
      lane: lane === "interactive" ? "foreground" : lane,
    }, { signal });
    return function releaseHostedPermit() {
      permit.release();
    };
  }
  async read<K extends keyof ServingReads>(
    kind: K,
    input: ServingReads[K]["input"],
    options: CatalogReadOptions,
  ): Promise<ServingReads[K]["result"]> {
    const scheduler = this.#start();
    if (!options.optional) scheduler.requested();
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    let owned = this.#owners.get(options.owner);
    if (!owned) this.#owners.set(options.owner, owned = new Set());
    owned.add(controller);
    const admission = this.cfg.context?.admission
      ? undefined
      : this.#readAdmission();
    try {
      return await scheduler.execute(
        async (signal, execution) => {
          const acquire = (signal: AbortSignal, lane: NativeReadLane) =>
            admission?.acquire(
              signal,
              execution.priority === "interactive",
              () => scheduler.interruptIO(signal),
              lane,
              options.warm,
            ) ?? this.admission(signal, lane);
          const client = new Client(
            this.cfg.harness,
            this.fetcher,
            (value, join) =>
              join ? execution.join(value) : execution.wait(value, "io"),
            acquire,
          );
          const metadata = this.#metadata ??= new ReadAdmission(
            undefined,
            this.statconcurrency,
          );
          const history = this.#history ??= new HistoryDatabase(
            harnessDb(this.cfg),
          );
          const yieldHistory = () =>
            execution.wait(
              new Promise<void>((resolve) => setTimeout(resolve, 0)),
            );
          function admitHistory<T>(work: () => T): Promise<T> {
            return client.readiness.run(
              signal,
              () => Promise.resolve(work()),
              options.priority === "background" ? "background" : "interactive",
            );
          }
          let historyReader = history.reader(
            this.cfg.attachments,
            yieldHistory,
          );
          if (kind.startsWith("history.")) {
            const sample = await client.json<Session[]>(
              "/experimental/session",
              {
                query: { limit: 1 },
                lane: "background",
                signal,
              },
            );
            const policy = this.cfg.attachments;
            historyReader = await admitHistory(function proveHistoryFile() {
              return history.provenReader(sample, policy, yieldHistory);
            });
          }
          const readers: ServingReaders = {
            "sessions.list": (input, signal) => {
              const lists = this.#lists ??= new SessionLists(
                client,
                () => Promise.resolve(undefined),
              );
              return lists.read(
                input,
                signal,
                client,
                (value) => execution.wait(value),
              );
            },
            "message.clock": (input, signal) =>
              this.#readClock(client, input.sessionID, input.messageID, signal),
            ...catalogReaders(
              client,
              acquire,
              (signal, lane) =>
                metadata.acquire(
                  signal,
                  options.priority === "user",
                  undefined,
                  lane,
                ),
              this.files?.(),
            ),
            ...historyReader.readers(admitHistory),
          };
          const reader = readers[kind];
          if (!reader) throw new Error("Provider read not selected");
          return await reader(input, signal);
        },
        signal,
        options.priority === "user" ? "interactive" : options.priority,
        true,
        false,
        options.optional === true && kind !== opencodeV1IsolatedModelRead,
        options.warm,
      );
    } finally {
      owned.delete(controller);
      if (!owned.size && this.#owners.get(options.owner) === owned) {
        this.#owners.delete(options.owner);
      }
    }
  }
  release(owner: string): void {
    for (const controller of this.#owners.get(owner) ?? []) controller.abort();
    this.#owners.delete(owner);
  }
  invalidateSessionLists(): void {
    this.#lists?.invalidate();
  }
  async stop(): Promise<void> {
    for (const owner of this.#owners.keys()) this.release(owner);
    await this.#scheduler?.stop();
    await this.#pump;
    this.#scheduler = undefined;
    this.#admission = undefined;
    this.#metadata = undefined;
    this.#history?.close();
    this.#history = undefined;
    this.#lists = undefined;
  }
}

export type ScheduledCatalogReads = Pick<CatalogExecutor, "read" | "release">;
