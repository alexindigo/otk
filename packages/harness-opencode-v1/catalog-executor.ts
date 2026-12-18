// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DigestPolicy,
  DigestScheduler,
  type NativeReadLane,
  type ProviderReaders,
  type ProviderReadKinds,
  type ProviderReadOptions,
  type ProviderReadPort,
  ReadAdmission,
} from "@otk/harness";
import { Client } from "./client.ts";
import { harnessDb, type OpencodeV1Config } from "./config.ts";
import { HistoryDatabase } from "./history.ts";
import { catalogReaders } from "./catalog-reads.ts";
import { Messages } from "./messages.ts";
import { messageOutput } from "./message-clock.ts";
import { SessionLists } from "./session-lists.ts";
import { opencodeV1IsolatedReads } from "./provider-reads.ts";

/** Standalone integrations inject the same scheduler policy; no derived DB is needed. */
export class CatalogExecutor implements ProviderReadPort {
  readonly reportsAdmission = true;
  #scheduler?: DigestScheduler;
  #owners = new Map<string, Set<AbortController>>();
  #pump?: Promise<void>;
  #wake = false;
  constructor(
    readonly cfg: OpencodeV1Config,
    readonly policy: DigestPolicy,
    readonly concurrency: number,
    readonly statconcurrency: number,
    readonly fetcher = fetch,
    readonly directory: (id: string) => string | undefined = () => undefined,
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
  #readAdmission(): ReadAdmission {
    return this.#admission ??= new ReadAdmission(
      undefined,
      this.concurrency,
    );
  }
  /** Serving reads borrow the same permission and joined preemption owner. */
  admission(signal: AbortSignal, lane: NativeReadLane): Promise<() => void> {
    return this.#readAdmission().acquire(signal, true, undefined, lane);
  }
  async read<K extends keyof ProviderReadKinds>(
    kind: K,
    input: ProviderReadKinds[K]["input"],
    options: ProviderReadOptions,
  ): Promise<ProviderReadKinds[K]["result"]> {
    const scheduler = this.#start();
    if (!options.optional) scheduler.requested();
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    let owned = this.#owners.get(options.owner);
    if (!owned) this.#owners.set(options.owner, owned = new Set());
    owned.add(controller);
    const admission = this.#readAdmission();
    try {
      return await scheduler.execute(
        async (signal, execution) => {
          const acquire = async (signal: AbortSignal, lane: NativeReadLane) => {
            const interactive = execution.priority === "interactive";
            const release = await admission.acquire(
              signal,
              interactive,
              () => scheduler.interruptIO(signal),
              options.catalog && lane !== "isolated"
                ? interactive ? "catalog" : "background"
                : lane,
              options.warm,
              options.catalog && lane !== "isolated" ? "catalog" : lane,
            );
            if (!signal.aborted) options.onAdmitted?.();
            return release;
          };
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
          const readers: ProviderReaders = {
            "opcv1.message.prefetch": async (input, signal) => ({
              page: await new Messages(client, this.directory).page(
                input.sessionID,
                input.limit,
                input.before,
                input.directory,
                signal,
              ),
            }),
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
            "message.clock": async (input, signal) =>
              messageOutput(
                (await new Messages(client, this.directory).get(
                  input.sessionID,
                  input.messageID,
                  signal,
                )).parts,
              ),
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
            ),
            ...history.reader(
              this.cfg.attachments,
              () =>
                execution.wait(
                  new Promise((resolve) => setTimeout(resolve, 0)),
                ),
            ).readers(),
          };
          const reader = readers[kind];
          if (!reader) throw new Error("Provider read not selected");
          return await reader(input, signal);
        },
        signal,
        options.priority === "user" ? "interactive" : options.priority,
        true,
        false,
        options.optional === true && !opencodeV1IsolatedReads.has(kind),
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
