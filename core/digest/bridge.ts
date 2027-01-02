// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DigestPolicy,
  type DigestPort,
  type DigestPublication,
  type DigestScope,
  type DirtySession,
  exactHistoryAttachments,
  type ProviderReadCodec,
  type ProviderReadCodecs,
  type ProviderReadKinds,
  type ProviderReadOptions,
} from "@otk/harness";
import type { SessionMetadata, TurnUsageSnapshot } from "@otk/protocol";
import { OperationFailure, StoppedError } from "@otk/protocol";
import { processStorage, type StorageAvailability } from "@otk/store";
import type { DigestNativeConfig } from "./providers.ts";
import type {
  DigestPressure,
  FromWorker,
  ProviderReadCommand,
  ReaderDeliveries,
  ToWorker,
} from "./protocol.ts";
import type { SectionObserver } from "../diagnostics.ts";
import { joinReaderWorker } from "./reader-join.ts";
import { prepareReaderSetup } from "./reader-setup.ts";
import type {
  AttachmentReference,
  BackgroundIndexCapability,
  HistoryAttachmentFact,
  HistoryAttachmentInput,
  HistoryAttachmentResult,
  HistoryAttachmentsInput,
  HistoryAttachmentsResult,
  HistoryEntryInput,
  HistoryEntryResult,
  HistoryListInput,
  HistoryListResult,
  ImagesAttachmentInput,
  ImagesAttachmentResult,
  ImagesListInput,
  ReaderReadInput,
  SessionID,
  SessionIdentitiesInput,
  SessionIdentitiesResult,
  Storage,
  TranscriptReport,
  UsageReadInput,
} from "@otk/contract";
import type { ReaderReadResult } from "./reader-generations.ts";
import { openInstanceStorage } from "./reader-storage.ts";
import { imageListFact } from "../reports/capability-data.ts";
import { usageReadFacts } from "../reports/hosted-reads.ts";
import {
  historyAttachmentFact,
  historyAttachmentRef,
  historyDirectory,
  historyEntryFact,
} from "./provider-reader.ts";
import { readerReadCodec } from "./reader-read-codec.ts";

export interface DigestBridgeOptions {
  /** Runtime identity for tracing, never a provider or cache key. */
  instance?: string;
  statePath: string;
  provider: string;
  native?: DigestNativeConfig;
  background?: BackgroundIndexCapability;
  /** Start the first scan only after the hosted live owner has reported ready. */
  managedReader?: true;
  policy: DigestPolicy;
  publish(value: DigestPublication): void;
  diagnostic?(error: Error): void;
  unready?(sessionIDs: readonly string[]): void;
  metadata?(
    entries: readonly SessionMetadata[],
    terminalInventory?: true,
    deliveries?: ReaderDeliveries,
  ): void;
  section?: SectionObserver;
  pressure?(value: DigestPressure): void;
  admission?(): void;
  reads?: ProviderReadCodecs;
  storage?: StorageAvailability;
  /** Storage key prefixes whose committed adapter writes should wake the digest reader. */
  readerWakePrefixes?: readonly string[];
}
interface Pending {
  receive(value: FromWorker): void;
  reject(error: unknown): void;
}
interface Shared {
  controller: AbortController;
  promise: Promise<unknown>;
  users: number;
}
interface QueuedDirty extends DirtySession {
  reasons: Set<DirtySession["reason"]>;
  deliveryRevision?: number;
}
function mergeDeliveryHints(
  previous: DirtySession["delivery"],
  next: DirtySession["delivery"],
  limit: number,
): DirtySession["delivery"] {
  if (!next) return previous;
  const keys = new Map(
    [...(previous?.witnesses ?? []), ...(next.witnesses ?? [])].map((
      witness,
    ) => [
      JSON.stringify([witness.id, witness.call]),
      witness,
    ]),
  );
  // A broad refresh recovers witnesses outside the coalescing budget.
  return {
    witnesses: [...keys.values()].slice(0, limit),
    refresh: previous?.refresh || next.refresh || keys.size > limit,
  };
}
interface QueuedDeletion {
  connection: number;
  sessionID: string;
  revision: number;
  metadata?: SessionMetadata;
  done: PromiseWithResolvers<void>;
}
type Command = ToWorker extends infer T
  ? T extends ToWorker ? Omit<T, "run" | "id"> : never
  : never;

/** An intentional lifecycle change, distinct from a caller abort or worker failure. */
class ReaderGenerationEnded extends StoppedError {}

/** Race a shared readiness wait against caller cancellation without aborting it. */
export function awaitWithSignal<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : error);
      },
    );
  });
}

/** An intentional reader replacement must not trigger a competing #retire(). */
export function shouldRetireWorkerFailure(
  error: unknown,
  replacing: boolean,
): boolean {
  return !replacing && !(error instanceof StoppedError);
}

export type HydratePurpose = "metadata" | "turns";

/** Keep metadata-only hydrations and turn-residency loads on disjoint leases. */
export function hydrateLeaseKey(
  purpose: HydratePurpose,
  retained: boolean,
  ids: readonly string[],
  turns = true,
): string {
  return `hydrate:${purpose}:${retained}:${turns}:${
    JSON.stringify([...new Set(ids)].sort())
  }`;
}

export interface DigestSequenceCursor {
  revision: number;
  part: number;
  last: boolean;
  snapshot: boolean;
}

/** Validate part ordering while allowing same-revision replays or snapshot restarts. */
export function acceptDigestSequence(
  previous: DigestSequenceCursor | undefined,
  incoming: {
    revision: number;
    part: number;
    last: boolean;
    snapshot?: boolean;
  },
): DigestSequenceCursor | undefined {
  const snapshot = !!incoming.snapshot;
  const startNew = !previous ||
    incoming.revision > previous.revision ||
    (incoming.revision === previous.revision &&
      (previous.last || (snapshot && incoming.part === 0)));
  const valid = startNew
    ? incoming.part === 0
    : incoming.revision === previous.revision &&
      !previous.last &&
      incoming.part === previous.part + 1 &&
      snapshot === previous.snapshot;
  return valid
    ? {
      revision: incoming.revision,
      part: incoming.part,
      last: incoming.last,
      snapshot,
    }
    : undefined;
}

export const DEFAULT_READER_WAKE_PREFIXES: readonly string[] = [
  "native.delivery.",
];

/** Wake the digest reader only when committed adapter writes match reader-consumed prefixes. */
export function shouldWakeReaderForStorageKeys(
  keys: readonly string[],
  prefixes: readonly string[] = DEFAULT_READER_WAKE_PREFIXES,
): boolean {
  return keys.some((key) => prefixes.some((prefix) => key.startsWith(prefix)));
}

/** Serving-isolate transport only. All native and derived SQLite stays in the worker. */
export class DigestBridge implements DigestPort {
  readonly reportsAdmission = true;
  #adapterArea?: ReturnType<typeof openInstanceStorage>;
  get adapterStorage(): Storage {
    if (this.#stop) throw new StoppedError("Digest bridge is stopped");
    const wakePrefixes = this.options.readerWakePrefixes ??
      DEFAULT_READER_WAKE_PREFIXES;
    return (this.#adapterArea ??= openInstanceStorage(
      this.options.statePath,
      this.options.provider,
      {
        committed: (keys) => {
          if (shouldWakeReaderForStorageKeys(keys, wakePrefixes)) {
            this.#wakeReader();
          }
        },
        busy: this.options.policy,
      },
    )).storage;
  }
  #readerWakeScheduled = false;

  #wakeReader(): void {
    if (!this.options.managedReader || !this.#running || !this.#readerReady) {
      return;
    }
    if (this.#readerWakeScheduled) return;
    this.#readerWakeScheduled = true;
    queueMicrotask(() => {
      this.#readerWakeScheduled = false;
      if (this.#running && this.#readerReady) {
        this.#post({ t: "reader.storage.changed" });
      }
    });
  }
  #progress: import("@otk/protocol").ProgressFacts[] = [];
  #progressListeners = new Set<
    (values: import("@otk/protocol").ProgressFacts[]) => void
  >();
  #readerInitialListeners = new Set<() => void>();
  #recoveryListeners = new Set<() => void>();
  #needsRecovery = false;
  #readerInitialCompleteConnection = -1;
  get managedReader(): boolean {
    return !!this.options.managedReader;
  }
  observeRecovery(listener: () => void): () => void {
    this.#recoveryListeners.add(listener);
    return () => {
      this.#recoveryListeners.delete(listener);
    };
  }
  observeReaderInitialComplete(listener: () => void): () => void {
    if (
      this.#readerReady &&
      this.#readerInitialCompleteConnection === this.#connection
    ) {
      listener();
      return () => {};
    }
    this.#readerInitialListeners.add(listener);
    return () => {
      this.#readerInitialListeners.delete(listener);
    };
  }
  progress(): import("@otk/protocol").ProgressFacts[] {
    return this.#progress;
  }
  observeProgress(
    listener: (values: import("@otk/protocol").ProgressFacts[]) => void,
  ): () => void {
    this.#progressListeners.add(listener);
    return () => {
      this.#progressListeners.delete(listener);
    };
  }
  #worker?: Worker;
  #run = "";
  #readerGeneration = 0;
  #readerReady = false;
  #opening?: AbortController;
  #replacement?: Promise<void>;
  #id = 0;
  #pending = new Map<number, Pending>();
  #shared = new Map<string, Shared>();
  #sequences = new Map<string, DigestSequenceCursor>();
  #start?: Promise<void>;
  #stop?: Promise<void>;
  #dirty = new Map<string, QueuedDirty>();
  #reportRevision = 0;
  #dirtyScheduled = false;
  #dirtyInFlight = false;
  #fineKeys = 0;
  #connection = 0;
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #retry?: ReturnType<typeof setTimeout>;
  #scopes = new Map<string, DigestScope>();
  #interactive = new Set<string>();
  #requestedAt = -Infinity;
  #discoveryProjects = new Map<string, boolean>();
  /** Population can admit a directory; current discovery policy can exclude it. */
  observeProjectPopulation(directory: string): void {
    if (!this.#discoveryProjects.has(directory)) {
      this.discoveryProject(directory, true);
    }
  }

  discoveryProject(directory: string, active: boolean): void {
    if (this.#discoveryProjects.get(directory) === active) return;
    this.#discoveryProjects.set(directory, active);
    if (this.#worker && this.#running) {
      this.#post({ t: "discovery.project", directory, active });
    }
  }
  #running = false;
  #readOwners = new Map<string, Set<AbortController>>();
  #deletions = new Map<string, QueuedDeletion>();
  #deleting = new Map<string, QueuedDeletion>();
  #deletionScheduled = false;
  #intents = new Map<
    string,
    { intent: string; connection: number; phase: "begin" | "confirmed" }
  >();
  #reconcile = false;
  #reconcileScheduled = false;
  constructor(readonly options: DigestBridgeOptions) {}
  get publishrows(): number {
    return this.options.policy.publishrows;
  }
  #post(command: Command): number {
    if (!this.#worker) throw new Error("Digest worker is unavailable");
    const id = ++this.#id;
    this.#worker.postMessage(
      { ...command, run: this.#run, id } satisfies ToWorker,
    );
    return id;
  }
  #task(run: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      run();
    }, 0);
    this.#timers.add(timer);
  }
  #fail(error: unknown): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.options.diagnostic?.(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
  #retire(worker: Worker, error: Error): void {
    if (worker !== this.#worker) return;
    if (this.#replacement) {
      // Replacement already owns retiring this worker and opening its successor.
      // Terminating on an unexpected error during replacement must settle the
      // stop join without clearing #start or allowing a concurrent #open().
      this.#worker = undefined;
      this.#running = false;
      this.#opening?.abort(error);
      worker.terminate();
      this.#fail(error);
      return;
    }
    const identities = [...this.#sequences.keys()];
    this.#needsRecovery = true;
    this.#sequences.clear();
    this.#worker = undefined;
    this.#running = false;
    this.#opening?.abort(error);
    this.#start = undefined;
    // The failed worker may have missed native events after its last ready
    // publication. Reconcile those same known identities, not a catalog scan.
    this.observe(
      this.#connection,
      identities.map((sessionID) => ({
        sessionID,
        revision: 0,
        reason: "messages",
      })),
    );
    // Fence callbacks before disposal, including reentrant worker errors.
    worker.terminate();
    this.#fail(error);
    this.options.unready?.(identities);
    for (const shared of this.#shared.values()) shared.controller.abort(error);
    this.#shared.clear();
    if (this.#stop || this.#replacement || this.#retry || this.#worker) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.#stop) return;
      const opening = this.#start = this.#open();
      void opening.catch((error) => {
        const owner = this.#worker;
        if (owner) {
          this.#retire(
            owner,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });
    }, this.options.policy.retryms);
  }
  start(): Promise<void> {
    if (this.#stop) {
      return Promise.reject(new ReaderGenerationEnded("Digest bridge stopped"));
    }
    clearTimeout(this.#retry);
    this.#retry = undefined;
    return this.#start ??= this.#open();
  }
  #awaitStart(signal: AbortSignal): Promise<void> {
    return awaitWithSignal(this.start(), signal);
  }

  #replaceReader(worker: Worker): void {
    if (this.#stop || this.#replacement || worker !== this.#worker) return;
    this.#needsRecovery = true;
    this.#running = false;
    this.#readerInitialCompleteConnection = -1;
    const error = new ReaderGenerationEnded("Reader generation replaced");
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const shared of this.#shared.values()) shared.controller.abort(error);
    this.#shared.clear();
    const gate = Promise.withResolvers<void>();
    const id = this.#post({ t: "stop" });
    this.#pending.set(id, {
      receive: (message) => {
        if (message.t === "stopped") {
          if (message.error) {
            this.options.diagnostic?.(new Error(message.error));
          }
          gate.resolve();
        }
      },
      reject: gate.reject,
    });
    const replacement = this.#replacement = joinReaderWorker(
      gate.promise,
      worker,
    ).then(
      function closed() {},
      this.options.diagnostic,
    ).finally(() => {
      this.#pending.delete(id);
      if (this.#worker === worker) this.#worker = undefined;
      this.#sequences.clear();
      if (this.#replacement === replacement) this.#replacement = undefined;
    });
    const start: Promise<void> = this.#start = replacement.then(
      (): Promise<void> | void => {
        if (this.#stop) return;
        if (this.#start !== start) return this.#start;
        return this.#open();
      },
    );
    void start.catch(this.options.diagnostic);
  }

  /** The host starts native authority with the matching report stream. */
  readerConnecting(): void {
    if (!this.options.managedReader || this.#stop) return;
    this.#readerReady = false;
    this.#readerInitialCompleteConnection = -1;
    const connection = this.#connection + 1;
    this.#connect(connection);
    if (this.#worker && this.#running && !this.#replacement) {
      this.#post({ t: "reader.connecting", connection });
    }
  }

  /** The live snapshot and buffered events are visible before historical facts. */
  readerStatus(ready: boolean, replace = false): void {
    if (!this.options.managedReader) return;
    const changed = this.#readerReady !== ready;
    this.#readerReady = ready;
    if (!ready || replace) this.#readerInitialCompleteConnection = -1;
    const worker = this.#worker;
    if (!worker || this.#stop || this.#replacement) return;
    if (ready && replace) this.#replaceReader(worker);
    else if (changed && this.#running) {
      this.#post({ t: ready ? "reader.ready" : "reader.disconnected" });
    }
  }
  async #open(): Promise<void> {
    const opening = this.#opening = new AbortController();
    const native = await prepareReaderSetup(
      this.options.background ?? {
        setup: () => Promise.resolve({ setup: this.options.native }),
      },
      { signal: opening.signal },
    ) as DigestNativeConfig;
    if (this.#opening === opening) this.#opening = undefined;
    if (this.#stop || opening.signal.aborted) {
      throw new ReaderGenerationEnded("Digest bridge stopped");
    }
    this.#worker?.terminate();
    this.options.admission?.();
    this.#run = crypto.randomUUID();
    const worker = this.#worker = new Worker(
      new URL("./worker.ts", import.meta.url),
      {
        type: "module",
        name: this.options.instance && `digest:${this.options.instance}`,
      },
    );
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (worker !== this.#worker || data.run !== this.#run) return;
      if ((this.#stop || this.#replacement) && data.t !== "stopped") return;
      if (data.t === "reader.changed") {
        this.#replaceReader(worker);
        return;
      }
      if (data.t === "reader.initial.complete") {
        if (this.#readerReady && data.connection === this.#connection) {
          this.#readerInitialCompleteConnection = data.connection;
          for (const listener of [...this.#readerInitialListeners]) listener();
        }
        return;
      }
      const start = performance.now();
      const values: FromWorker[] = data.t === "digests"
        ? data.values.map((value) => ({
          ...value,
          t: "digest",
          run: data.run,
          id: 0,
        }))
        : [data];
      for (const value of values) {
        const data = value;
        if (data.t === "digest") {
          const next = acceptDigestSequence(
            this.#sequences.get(data.sessionID),
            data,
          );
          if (next) {
            this.#sequences.set(data.sessionID, next);
            this.options.publish({
              sessionID: data.sessionID,
              revision: data.revision,
              delta: data.delta,
              sequence: {
                snapshot: next.snapshot,
                part: next.part,
                last: next.last,
              },
            });
            if (data.delta.deleted?.how === "otk") {
              this.#intents.delete(data.sessionID);
            }
          }
        } else if (data.t === "progress") {
          this.#progress = data.values;
          for (const listener of this.#progressListeners) listener(data.values);
        } else if (data.t === "pressure") {
          this.options.pressure?.(data);
        } else if (data.t === "storage") {
          const storage = this.options.storage ?? processStorage;
          const database = `${this.options.statePath}/digest-worker`;
          storage.remote(database, data.state);
          const keys = [...this.#sequences.keys()];
          if (data.state.degraded) this.options.unready?.(keys);
          else if (data.state.gap) {
            // A successful real commit re-admits demanded derived state and
            // native catalog observation, never certifies the missing interval.
            this.observe(
              this.#connection,
              keys.map((sessionID) => ({
                sessionID,
                revision: 0,
                reason: "messages",
              })),
            );
            this.#reconcile = this.#connection > 0;
            this.#maybeReconcile();
          }
        } else if (data.t === "error") {
          const error = new Error(data.message, {
            cause: { scope: data.scope, sessionID: data.sessionID },
          });
          const pending = this.#pending.get(data.id);
          if (pending) {
            this.#pending.delete(data.id);
            pending.reject(error);
          } else this.options.diagnostic?.(error);
        } else if (data.t === "catalog" && data.id === 0) {
          if (
            !data.terminalInventory ||
            this.#readerReady && data.connection === this.#connection
          ) {
            const entries = data.terminalInventory
              ? data.entries.filter(({ id }) =>
                this.#intents.get(id)?.phase !== "confirmed" &&
                !this.#deletions.has(id) && !this.#deleting.has(id)
              )
              : data.entries;
            this.options.metadata?.(
              entries,
              data.terminalInventory,
              data.readerDeliveries,
            );
          }
        } else this.#pending.get(data.id)?.receive(data);
      }
      if (
        data.t === "digest" || data.t === "digests" || data.t === "catalog" ||
        data.t === "detail" || data.t === "read.result" || data.t === "projects"
      ) {
        const workms = performance.now() - start;
        this.#task(() => {
          if (worker === this.#worker) {
            this.#post(
              data.t === "read.result" && data.replyCredit
                ? { t: "read.credit", workms }
                : { t: "credit", publications: 1, workms },
            );
          }
        });
      }
      this.options.section?.(`worker:${data.t}`, performance.now() - start);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.#retire(worker, new Error(event.message || "Digest worker failed"));
    };
    const gate = Promise.withResolvers<void>();
    const id = this.#post({
      t: "start",
      instance: this.options.instance,
      provider: this.options.provider,
      generation: ++this.#readerGeneration,
      managedReader: this.options.managedReader,
      readerMembers: this.options.background &&
        (this.options.background.reads ?? []),
      statePath: this.options.statePath,
      native,
      policy: this.options.policy,
      since: Date.now(),
      connection: this.#connection,
      diagnostics: !!this.options.pressure,
      ...((this.options.storage ?? processStorage).failure(
          `${this.options.statePath}/digest-worker`,
        )
        ? { storageRecovery: true as const }
        : {}),
    });
    this.#pending.set(id, {
      receive: (value) => {
        if (value.t === "accepted") {
          this.#pending.delete(id);
          void (async () => {
            if (Number.isFinite(this.#requestedAt)) {
              this.#post({
                t: "requested",
                elapsed: performance.now() - this.#requestedAt,
              });
            }
            for (const [directory, active] of this.#discoveryProjects) {
              this.#post({ t: "discovery.project", directory, active });
            }
            for (const [owner, value] of this.#scopes) {
              this.#post({ t: "scope", owner, ...value });
            }
            for (const owner of this.#interactive) {
              this.#post({ t: "interactive", owner, active: true });
            }
            for (const [sessionID, value] of this.#intents) {
              if (value.connection !== this.#connection) continue;
              for (
                const phase of value.phase === "confirmed"
                  ? ["begin", "confirmed"] as const
                  : ["begin"] as const
              ) {
                await this.#request(
                  {
                    t: "deleteIntent",
                    sessionID,
                    intent: value.intent,
                    phase,
                    connection: value.connection,
                  },
                  new AbortController().signal,
                  (message) =>
                    message.t === "accepted" ? { value: undefined } : undefined,
                );
              }
            }
            this.#running = true;
            if (this.#readerReady) this.#post({ t: "reader.ready" });
            this.#scheduleDirty();
            for (const [directory, active] of this.#discoveryProjects) {
              this.#post({ t: "discovery.project", directory, active });
            }
            this.#reconcile = this.#connection > 0;
            gate.resolve();
            if (this.#needsRecovery) {
              this.#needsRecovery = false;
              for (const listener of [...this.#recoveryListeners]) listener();
            }
            this.#scheduleDeleted();
            this.#maybeReconcile();
          })().catch(gate.reject);
        }
      },
      reject: gate.reject,
    });
    return gate.promise;
  }
  async #lease<T>(
    key: string,
    signal: AbortSignal,
    create: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    let shared = this.#shared.get(key);
    if (!shared) {
      const controller = new AbortController();
      shared = { controller, promise: create(controller.signal), users: 0 };
      this.#shared.set(key, shared);
      const owner = shared;
      void shared.promise.finally(() => {
        if (this.#shared.get(key) === owner) this.#shared.delete(key);
      }).catch(() => {});
    }
    const owner = shared;
    owner.users++;
    const gate = Promise.withResolvers<T>();
    const abort = () => gate.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void owner.promise.then((value) => gate.resolve(value as T), gate.reject);
    try {
      return await gate.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      if (--owner.users === 0) {
        if (this.#shared.get(key) === owner) this.#shared.delete(key);
        owner.controller.abort(
          new DOMException("Digest read released", "AbortError"),
        );
      }
    }
  }
  async #request<T>(
    command: Command,
    signal: AbortSignal,
    reduce: (value: FromWorker) => { value: T } | undefined,
    promotion?: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.#stop) throw new ReaderGenerationEnded("Digest bridge stopped");
    if (this.#replacement) {
      throw new ReaderGenerationEnded("Reader generation replaced");
    }
    const gate = Promise.withResolvers<T>();
    const id = this.#id + 1;
    const worker = this.#worker, run = this.#run;
    const promote = () => {
      if (this.#pending.has(id) && worker === this.#worker) {
        worker?.postMessage({ t: "read.promote", run, id } satisfies ToWorker);
      }
    };
    const cancel = () => {
      if (!worker || worker !== this.#worker) return;
      if (command.t === "read") {
        worker.postMessage(
          { t: "read.cancel", run, id } satisfies ToWorker,
        );
      } else {
        worker.postMessage(
          { t: "cancel", run, id: ++this.#id, request: id } satisfies ToWorker,
        );
      }
    };
    const abort = () => {
      if (this.#pending.delete(id)) {
        try {
          cancel();
        } finally {
          gate.reject(signal.reason);
        }
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    this.#pending.set(id, {
      receive: (message) => {
        try {
          const result = reduce(message);
          if (result) {
            this.#pending.delete(id);
            gate.resolve(result.value);
          }
        } catch (error) {
          this.#pending.delete(id);
          cancel();
          gate.reject(error);
        }
      },
      reject: gate.reject,
    });
    try {
      this.#post(command);
      promotion?.addEventListener("abort", promote, { once: true });
      if (promotion?.aborted) promote();
    } catch (error) {
      this.#pending.delete(id);
      gate.reject(error);
    }
    try {
      return await gate.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      promotion?.removeEventListener("abort", promote);
    }
  }
  async admission(
    signal: AbortSignal,
    lane: import("@otk/harness").NativeReadLane,
  ): Promise<() => void> {
    for (;;) {
      signal.throwIfAborted();
      try {
        return await this.#acquireAdmission(signal, lane);
      } catch (error) {
        signal.throwIfAborted();
        if (this.#stop || !(error instanceof ReaderGenerationEnded)) {
          throw error;
        }
        // Foreground work still needs a permit. Requeue on the new owner;
        // the retired worker never transfers its permits across generations.
      }
    }
  }
  async #acquireAdmission(
    signal: AbortSignal,
    lane: import("@otk/harness").NativeReadLane,
  ): Promise<() => void> {
    await this.#awaitStart(signal);
    signal.throwIfAborted();
    if (this.#stop || this.#replacement || !this.#worker) {
      throw new ReaderGenerationEnded("Reader generation replaced");
    }
    const worker = this.#worker, run = this.#run;
    const request = this.#id + 1;
    await this.#request(
      { t: "native.acquire", lane },
      signal,
      (value) =>
        value.t === "native.granted" ? { value: undefined } : undefined,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (worker === this.#worker && run === this.#run && !this.#stop) {
        this.#post({ t: "native.release", request });
      }
    };
  }
  async hydrate(
    ids: readonly string[],
    signal: AbortSignal,
    retained = false,
    options?: { turns?: boolean },
  ): Promise<void> {
    const turns = options?.turns ?? true;
    await this.#awaitStart(signal);
    await this.#lease(
      hydrateLeaseKey("metadata", retained, ids, turns),
      signal,
      (owned) =>
        this.#request(
          {
            t: "hydrate",
            sessions: [...new Set(ids)],
            retained,
            ...(turns ? {} : { turns: false }),
          },
          owned,
          (message) =>
            message.t === "accepted" ? { value: undefined } : undefined,
        ),
    );
  }
  async loadTurns(id: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      try {
        await this.#awaitStart(signal);
        await this.#lease(
          hydrateLeaseKey("turns", true, [id], true),
          signal,
          (owned) =>
            this.#request(
              { t: "hydrate", sessions: [id], retained: true, turns: true },
              owned,
              (message) =>
                message.t === "accepted" ? { value: undefined } : undefined,
            ),
        );
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (this.#stop || !(error instanceof ReaderGenerationEnded)) {
          throw error;
        }
      }
    }
  }
  #catalogRequested = false;
  async projectEvidence(
    input: import("@otk/harness").ProjectEvidenceRequest,
    signal: AbortSignal,
  ): Promise<import("@otk/harness").ProjectEvidence> {
    await this.#awaitStart(signal);
    return await this.#request(
      { t: "projects.evidence", input },
      signal,
      (reply) =>
        reply.t === "projects.evidence" ? { value: reply.evidence } : undefined,
    );
  }
  async projects(
    connection: number,
    signal: AbortSignal,
    publish?: (
      projects: readonly import("@otk/harness").ProjectSeed[],
    ) => void | Promise<void>,
    directory?: string,
  ): Promise<
    { projects: import("@otk/harness").ProjectSeed[]; hints?: string[] }
  > {
    await this.#awaitStart(signal);
    this.#connect(connection);
    return await this.#lease(
      `projects:${connection}:${directory ?? ""}`,
      signal,
      async (owned) => {
        const projects: import("@otk/harness").ProjectSeed[] = [];
        let part = 0;
        let delivered: Promise<void> | undefined;
        const result = this.#request(
          { t: "projects", connection, directory },
          owned,
          (message) => {
            if (message.t !== "projects") return;
            if (message.part !== part++) {
              throw new Error(
                "Out-of-order project seeds",
              );
            }
            projects.push(...message.projects);
            if (publish) {
              const publishPage = () => {
                owned.throwIfAborted();
                return publish(message.projects);
              };
              const next = delivered
                ? delivered.then(publishPage)
                : publishPage();
              if (next) {
                delivered = next;
                // The IPC request may still have more pages to drain.
                void next.catch(() => {});
              }
            }
            return message.last
              ? { value: { projects, hints: message.hints } }
              : undefined;
          },
        );
        try {
          const value = await result;
          await delivered;
          return value;
        } catch (error) {
          await delivered?.catch(() => {});
          throw error;
        }
      },
    );
  }
  async catalog(
    connection: number,
    signal: AbortSignal,
  ): Promise<
    { entries: SessionMetadata[]; authoritative: boolean; hints?: string[] }
  > {
    this.#catalogRequested = true;
    await this.#awaitStart(signal);
    this.#connect(connection);
    return await this.#lease(`catalog:${connection}`, signal, (owned) => {
      const entries: SessionMetadata[] = [], hints: string[] = [];
      let part = 0, hasHints = false;
      return this.#request({ t: "catalog", connection }, owned, (message) => {
        if (message.t !== "catalog") return;
        if (message.connection !== connection || message.part !== part++) {
          throw new Error("Out-of-order digest catalog");
        }
        this.options.metadata?.(message.entries);
        entries.push(...message.entries);
        if (message.hints) {
          hasHints = true;
          hints.push(...message.hints);
        }
        if (message.last) {
          return {
            value: {
              entries,
              authoritative: message.authoritative,
              ...(hasHints ? { hints } : {}),
            },
          };
        }
      });
    });
  }
  #connect(connection: number): void {
    if (connection > this.#connection) {
      this.#dirty.clear();
      this.#fineKeys = 0;
    }
    this.#connection = Math.max(this.#connection, connection);
    this.#reconcile = false;
    for (const [id, value] of this.#intents) {
      if (value.connection !== this.#connection) this.#intents.delete(id);
    }
    for (const [id, value] of this.#deletions) {
      if (value.connection !== this.#connection) {
        this.#deletions.delete(id);
        value.done.resolve();
      }
    }
    this.#scheduleDirty();
  }
  async detail(
    sessionID: string,
    turnID: string,
    signal: AbortSignal,
  ): Promise<TurnUsageSnapshot> {
    await this.#awaitStart(signal);
    return await this.#lease(
      `detail:${JSON.stringify([sessionID, turnID])}`,
      signal,
      (owned) => {
        const detail: TurnUsageSnapshot = {
          sessionID,
          turnID,
          revision: 0,
          summary: {
            calls: 0,
            contextPeak: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            cost: 0,
          },
          calls: [],
        };
        let part = 0, total = false;
        return this.#request(
          { t: "detail", sessionID, turnID },
          owned,
          (message) => {
            if (message.t !== "detail") return;
            if (
              message.sessionID !== sessionID || message.turnID !== turnID ||
              message.part !== part++
            ) {
              throw new Error("Out-of-order digest detail");
            }
            if (message.summary) {
              detail.summary = message.summary;
              if (message.aggregation) detail.aggregation = message.aggregation;
              detail.revision = message.revision;
              total = true;
            }
            detail.calls.push(...message.calls);
            if (message.last) {
              if (!total) throw new Error("Missing digest detail total");
              return { value: detail };
            }
          },
        );
      },
    );
  }
  async retainedList(
    input: import("@otk/protocol").SessionListInput,
    signal: AbortSignal,
  ): Promise<SessionMetadata[]> {
    signal.throwIfAborted();
    await this.#awaitStart(signal);
    return await this.#request(
      { t: "retained.list", input },
      signal,
      (message) =>
        message.t === "retained.list" ? { value: message.items } : undefined,
    );
  }
  async readMember(
    request: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<ReaderReadResult> {
    signal.throwIfAborted();
    if (this.#stop) return { served: false };
    try {
      return await this.#readCurrentMember(request, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ReaderGenerationEnded) return { served: false };
      throw error;
    }
  }
  async #readCurrentMember(
    { member, input }: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<ReaderReadResult> {
    if (!this.options.background?.reads?.includes(member)) {
      return { served: false };
    }

    if (member === "usage.get") {
      const { id, turnID } = input as UsageReadInput;
      const detail = await this.detail(id, turnID, signal);
      signal.throwIfAborted();
      return { served: true, value: usageReadFacts(detail) };
    }

    if (member === "history.entry" && this.options.reads?.["history.entries"]) {
      const { id, message } = input as HistoryEntryInput;
      const [entry] = await this.read("history.entries", {
        keys: [{ sessionID: id, messageID: message }],
      }, { owner: crypto.randomUUID(), priority: "user", signal });
      signal.throwIfAborted();
      const value: HistoryEntryResult = entry
        ? { entry: historyEntryFact(entry) }
        : {};
      return { served: true, value };
    }

    if (member === "history.list" && this.options.reads?.["history.list"]) {
      const { workspace } = input as HistoryListInput;
      const items = await this.read(member, {
        directory: historyDirectory(workspace),
      }, { owner: crypto.randomUUID(), priority: "user", signal });
      signal.throwIfAborted();
      const value: HistoryListResult = { items: items.map(historyEntryFact) };
      return { served: true, value };
    }

    if (
      member === "history.attachments" &&
      this.options.reads?.["history.attachments"]
    ) {
      const { refs } = input as HistoryAttachmentsInput;
      const items = await this.#readHistoryAttachments(refs, signal);
      const value: HistoryAttachmentsResult = { items };
      return { served: true, value };
    }

    if (
      member === "history.attachment" &&
      this.options.reads?.["history.attachments"]
    ) {
      const { ref } = input as HistoryAttachmentInput;
      const [{ attachment }] = await this.#readHistoryAttachments(
        [ref],
        signal,
      );
      const value: HistoryAttachmentResult = { attachment };
      return { served: true, value };
    }

    if (member === "images.attachment") {
      const { id, ref, maxBytes } = input as ImagesAttachmentInput;
      const [item] = await this.read(member, {
        sessionID: id,
        messageID: ref.message,
        partID: ref.part,
        maxBytes,
      }, {
        owner: `image:${crypto.randomUUID()}`,
        priority: "user",
        signal,
      });
      if (!item) return { served: true, value: {} };
      const { name, mime, dataBase64 } = item.part;
      const value: ImagesAttachmentResult = {
        attachment: { name, mime, dataBase64 },
      };
      return { served: true, value };
    }

    if (member === "images.list") {
      const { id, before, source, filter, limit } = input as ImagesListInput;
      if (typeof id !== "string" || typeof source !== "string") {
        return { served: false };
      }
      if (source !== "attached" && source !== "tool") {
        return {
          served: true,
          value: { items: [], count: 0, complete: false, unsupported: true },
        };
      }
      const page = await this.read(member, {
        id,
        source: source === "attached" ? "attached" : "tool",
        filter,
        limit,
        before: before && [before.sequence, before.message, before.part],
      }, {
        owner: `image-list:${crypto.randomUUID()}`,
        priority: "user",
        signal,
      });
      return { served: true, value: imageListFact(page) };
    }

    if (member !== "sessions.identities") {
      return await this.read("reader.foreground", { member, input }, {
        owner: `reader:${crypto.randomUUID()}`,
        priority: "user",
        signal,
      });
    }

    const { ids } = input as SessionIdentitiesInput;
    const rows = await this.read("identity.batch", { ids: [...ids] }, {
      owner: `identity:${crypto.randomUUID()}`,
      priority: "user",
      signal,
    });
    // Only V2 serves this member in the managed worker. Its native identity
    // facts carry just a directory workspace and an optional qualified parent.
    const value: SessionIdentitiesResult = {
      items: rows.map(function identityFact({ id, directory, parentID }) {
        return {
          id: id as SessionID,
          workspace: { kind: "directory", path: directory },
          ...(parentID === undefined
            ? {}
            : { parentID: parentID as SessionID }),
        };
      }),
    };
    return { served: true, value };
  }
  async #readHistoryAttachments(
    references: readonly AttachmentReference[],
    signal: AbortSignal,
  ): Promise<HistoryAttachmentFact[]> {
    if (!references.length) return [];
    const refs = references.map(historyAttachmentRef);
    const items = await this.read("history.attachments", { refs }, {
      owner: crypto.randomUUID(),
      priority: "user",
      signal,
    });
    signal.throwIfAborted();
    return exactHistoryAttachments(refs, items).map(historyAttachmentFact);
  }
  async read<K extends keyof ProviderReadKinds>(
    kind: K,
    input: ProviderReadKinds[K]["input"],
    options: ProviderReadOptions,
  ): Promise<ProviderReadKinds[K]["result"]> {
    const controller = new AbortController();
    const owners = this.#readOwners.get(options.owner) ??
      new Set<AbortController>();
    owners.add(controller);
    this.#readOwners.set(options.owner, owners);
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      signal.throwIfAborted();
      await this.#awaitStart(signal);
      signal.throwIfAborted();
      const codec = (kind === "reader.foreground"
        ? readerReadCodec
        : this.options.reads?.[kind]) as ProviderReadCodec<K> | undefined;
      if (!codec) {
        throw new Error("Provider read not selected");
      }
      const builder = codec.create();
      let part = 0;
      const promotion = options.warm?.aborted ? undefined : options.warm;
      return await this.#request(
        {
          t: "read",
          owner: options.owner,
          kind,
          input,
          priority: options.warm?.aborted ? "user" : options.priority,
          optional: options.warm?.aborted ? undefined : options.optional,
          ...(options.catalog ? { catalog: true } : {}),
          ...(options.onAdmitted ? { reportAdmission: true } : {}),
          ...(promotion ? { promotable: true } : {}),
        } as ProviderReadCommand,
        signal,
        (message) => {
          if (message.t === "read.admitted") {
            options.onAdmitted?.();
            return;
          }
          if (message.t === "read.failure") {
            throw new OperationFailure(
              message.outcome,
              message.failure.code,
              message.failure,
              message.failure.facts,
              message.failure.diagnosticID,
            );
          }
          if (message.t !== "read.result") {
            return;
          }
          if (
            message.kind !== kind || message.part !== part++
          ) {
            throw new Error("Out-of-order provider read");
          }
          builder.append(message.value);
          if (message.last) {
            return { value: builder.finish() };
          }
        },
        promotion,
      );
    } finally {
      owners.delete(controller);
      if (!owners.size && this.#readOwners.get(options.owner) === owners) {
        this.#readOwners.delete(options.owner);
      }
    }
  }
  async transcriptMetadata(
    sessionID: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff?: string,
    _boundary?: import("@otk/harness").DigestBoundary,
    foreground?: boolean,
  ): Promise<import("@otk/harness").TranscriptMetadata> {
    await this.#awaitStart(signal);
    return await this.#lease(
      `transcript:${JSON.stringify([sessionID, turns, cutoff, foreground])}`,
      signal,
      (owned) =>
        this.#request(
          {
            t: "transcript",
            sessionID,
            turns: [...turns],
            cutoff,
            foreground,
          },
          owned,
          (message) => {
            if (message.t !== "transcript") return;
            if (message.sessionID !== sessionID) {
              throw new Error("Transcript metadata identity mismatch");
            }
            return { value: message.metadata };
          },
        ),
    );
  }
  deleted(
    connection: number,
    sessionID: string,
    revision: number,
    metadata?: SessionMetadata,
  ): Promise<void> {
    if (this.#stop || connection !== this.#connection) return Promise.resolve();
    if (metadata && metadata.id !== sessionID) {
      return Promise.reject(new Error("Deletion metadata identity mismatch"));
    }
    const retained = metadata && structuredClone(metadata);
    const queued = this.#deletions.get(sessionID);
    if (queued) {
      if (retained && revision >= queued.revision) queued.metadata = retained;
      queued.revision = Math.max(queued.revision, revision);
      return queued.done.promise;
    }
    const inflight = this.#deleting.get(sessionID);
    if (
      inflight && inflight.revision >= revision &&
      (!retained || inflight.metadata)
    ) return inflight.done.promise;
    const value: QueuedDeletion = {
      connection,
      sessionID,
      revision,
      ...(retained ? { metadata: retained } : {}),
      done: Promise.withResolvers<void>(),
    };
    this.#deletions.set(sessionID, value);
    this.#scheduleDeleted();
    return value.done.promise;
  }
  #scheduleDeleted(): void {
    if (
      !this.#running || this.#stop || this.#deletionScheduled ||
      this.#deleting.size || !this.#deletions.size
    ) return;
    this.#deletionScheduled = true;
    this.#task(() => {
      this.#deletionScheduled = false;
      if (!this.#running || this.#stop || this.#deleting.size) return;
      const connection = this.#connection;
      const batch = [...this.#deletions.values()].slice(
        0,
        Math.min(this.options.policy.batch, this.options.policy.maxpending),
      );
      if (!batch.length) return;
      for (const value of batch) {
        this.#deletions.delete(value.sessionID);
        this.#deleting.set(value.sessionID, value);
      }
      const worker = this.#worker;
      void this.#request(
        {
          t: "deleted",
          connection,
          sessions: batch.map(({ sessionID, revision, metadata }) => ({
            sessionID,
            revision,
            ...(metadata ? { metadata } : {}),
          })),
        },
        new AbortController().signal,
        (message) =>
          message.t === "accepted" ? { value: undefined } : undefined,
      ).then(() => {
        for (const value of batch) {
          this.#deleting.delete(value.sessionID);
          value.done.resolve();
        }
        this.#scheduleDeleted();
        this.#maybeReconcile();
      }, (error) => {
        for (const value of batch) {
          this.#deleting.delete(value.sessionID);
          if (this.#stop) value.done.reject(error);
          else if (connection !== this.#connection) value.done.resolve();
          else {
            const next = this.#deletions.get(value.sessionID);
            if (next) {
              next.metadata ??= value.metadata;
              next.revision = Math.max(next.revision, value.revision);
              void next.done.promise.then(
                value.done.resolve,
                value.done.reject,
              );
            } else this.#deletions.set(value.sessionID, value);
          }
        }
        if (
          worker && worker === this.#worker && !this.#stop &&
          shouldRetireWorkerFailure(error, !!this.#replacement)
        ) {
          this.#retire(
            worker,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });
    });
  }
  #maybeReconcile(): void {
    if (
      !this.#reconcile || this.#reconcileScheduled || !this.#running ||
      this.#deletions.size || this.#deleting.size || this.#stop
    ) return;
    this.#reconcileScheduled = true;
    this.#task(() => {
      this.#reconcileScheduled = false;
      if (
        !this.#reconcile || !this.#running || this.#deletions.size ||
        this.#deleting.size || this.#stop
      ) return;
      this.#reconcile = false;
      const worker = this.#worker;
      const signal = new AbortController().signal;
      void (this.#catalogRequested
        ? this.catalog(this.#connection, signal)
        : this.projects(this.#connection, signal)).catch(
          (error) => {
            if (
              worker && worker === this.#worker && !this.#stop &&
              shouldRetireWorkerFailure(error, !!this.#replacement)
            ) {
              this.#retire(
                worker,
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          },
        );
    });
  }
  observe(connection: number, dirty: readonly DirtySession[]): void {
    if (this.#stop || connection !== this.#connection) return;
    for (const item of dirty) {
      const old = this.#dirty.get(item.sessionID);
      const messages = item.reason === "attention" || item.reason === "delivery"
        ? old?.messages
        : old &&
            ![...old.reasons].every((reason) =>
              reason === "attention" || reason === "delivery"
            )
        ? old.messages && item.messages
          ? [...new Set([...old.messages, ...item.messages])]
          : undefined
        : item.messages && [...new Set(item.messages)];
      const retained =
        messages && messages.length <= this.options.policy.maxpending
          ? messages
          : undefined;
      this.#fineKeys += (retained?.length ?? 0) - (old?.messages?.length ?? 0);
      this.#dirty.set(item.sessionID, {
        ...item,
        metadata: item.metadata ?? old?.metadata,
        revision: item.reason === "delivery"
          ? old?.revision ?? 0
          : Math.max(old?.revision ?? 0, item.revision),
        deliveryRevision: item.reason === "delivery"
          ? Math.max(old?.deliveryRevision ?? 0, item.revision)
          : old?.deliveryRevision,
        messages: retained,
        delivery: mergeDeliveryHints(
          old?.delivery,
          item.delivery,
          this.options.policy.maxpending,
        ),
        reasons: new Set([...(old?.reasons ?? []), item.reason]),
      });
      if (this.#fineKeys > this.options.policy.maxpending) {
        for (const pending of this.#dirty.values()) delete pending.messages;
        this.#fineKeys = 0;
      }
    }
    this.#scheduleDirty();
  }
  requestTranscriptCoverage(
    sessionID: string,
    priority: "attention" | "background",
    boundary?: import("@otk/harness").DigestBoundary,
  ): void {
    if (!this.#worker || this.#stop) return;
    this.#post({
      t: "transcript.coverage",
      connection: this.#connection,
      sessionID,
      priority,
      boundary,
    });
  }

  observeMetadata(row: SessionMetadata, previous?: SessionMetadata): void {
    if (
      row.activityAuthority !== "current" ||
      !digestMetadataChanged(row, previous)
    ) return;
    this.observe(this.#connection, [{
      sessionID: row.id,
      revision: ++this.#reportRevision,
      reason: "metadata",
      ...(this.options.managedReader && row.directory
        ? { metadata: nativeScalarMetadata(row) }
        : {}),
    }]);
  }

  observeTranscript(
    report: TranscriptReport,
    row?: SessionMetadata,
  ): void {
    if (!this.options.managedReader) return;
    const ids = new Set(report.changed ?? []);
    for (const id of report.endedReplies ?? []) ids.add(id);
    for (const id of report.remove?.messages ?? []) ids.add(id);
    for (const { message } of report.remove?.parts ?? []) ids.add(message);
    const tools = new Set(report.changed ?? []);
    for (const { message, part } of report.upsert?.parts ?? []) {
      if (part.kind !== "tool") continue;
      ids.add(message);
      tools.add(message);
    }
    const changes: DirtySession[] = [];
    const affectsIndex = report.changed !== undefined || ids.size > 0 ||
      report.invalid !== undefined;
    if (!affectsIndex && !tools.size) return;
    const revision = ++this.#reportRevision, sessionID = report.session;
    const metadata = row?.directory ? nativeScalarMetadata(row) : undefined;
    if (affectsIndex) {
      changes.push({
        sessionID,
        revision,
        reason: "messages",
        messages: report.invalid ? undefined : [...ids],
        ...(metadata ? { metadata } : {}),
      });
    }
    if (tools.size) {
      changes.push({
        sessionID,
        revision,
        reason: "helper",
        messages: [...tools],
      });
    }
    this.observe(this.#connection, changes);
  }
  attention(sessionID: string): void {
    this.observe(this.#connection, [{
      sessionID,
      revision: 0,
      reason: "attention",
    }]);
  }
  #scheduleDirty(): void {
    if (
      this.#worker && this.#running && !this.#stop && this.#dirty.size &&
      !this.#dirtyScheduled && !this.#dirtyInFlight
    ) {
      this.#dirtyScheduled = true;
      this.#task(() => {
        this.#dirtyScheduled = false;
        if (
          !this.#worker || !this.#running || this.#stop || this.#dirtyInFlight
        ) {
          return;
        }
        const connection = this.#connection;
        const queued = [...this.#dirty.values()].slice(
          0,
          Math.min(this.options.policy.batch, this.options.policy.maxpending),
        );
        const sessions: DirtySession[] = [];
        for (const pending of queued) {
          this.#dirty.delete(pending.sessionID);
          this.#fineKeys -= pending.messages?.length ?? 0;
          for (const reason of pending.reasons) {
            sessions.push({
              sessionID: pending.sessionID,
              revision: reason === "delivery"
                ? pending.deliveryRevision ?? 0
                : pending.revision,
              reason,
              messages: pending.messages,
              metadata: pending.metadata,
              ...(reason === "delivery" && { delivery: pending.delivery }),
            });
          }
        }
        this.#dirtyInFlight = true;
        void this.#request(
          { t: "dirty", connection, sessions },
          new AbortController().signal,
          (message) =>
            message.t === "accepted" ? { value: undefined } : undefined,
        ).then(() => {
          this.#dirtyInFlight = false;
          this.#scheduleDirty();
        }, () => {
          this.#dirtyInFlight = false;
          // A failed generation may lose an acknowledgement, never an invalidation.
          // Reconciliation markers are sufficient; do not retain message payloads.
          if (!this.#stop && connection === this.#connection) {
            this.observe(
              connection,
              sessions.map((item) => ({ ...item, messages: undefined })),
            );
          }
        });
      });
    }
  }
  async deleteIntent(
    sessionID: string,
    intent: string,
    phase: "begin" | "confirmed" | "failed",
    connection: number,
  ): Promise<void> {
    if (connection !== this.#connection || this.#stop) return;
    if (phase === "begin") {
      this.#intents.set(sessionID, { intent, connection, phase });
    } else if (this.#intents.get(sessionID)?.intent === intent) {
      if (phase === "failed") this.#intents.delete(sessionID);
      else this.#intents.set(sessionID, { intent, connection, phase });
    }
    await this.start();
    await this.#request(
      { t: "deleteIntent", sessionID, intent, phase, connection },
      new AbortController().signal,
      (message) => message.t === "accepted" ? { value: undefined } : undefined,
    );
  }
  /** Bracket the adapter effect with the same durable intent as the observed
   * deletion. A report can arrive before the native call resolves. */
  async withRemovalIntent(
    id: string,
    remove: () => Promise<void>,
  ): Promise<void> {
    const connection = this.#connection, intent = crypto.randomUUID();
    await this.deleteIntent(id, intent, "begin", connection);
    try {
      await remove();
      await this.deleteIntent(id, intent, "confirmed", connection);
      const observed = this.#deletions.get(id) ?? this.#deleting.get(id);
      if (observed?.connection === connection) await observed.done.promise;
    } catch (error) {
      await this.deleteIntent(id, intent, "failed", connection);
      throw error;
    }
  }
  /** A fenced adapter report supplies evidence; the worker owns the tombstone. */
  observeRemoval(id: string, metadata?: SessionMetadata): void {
    void this.deleted(this.#connection, id, Date.now(), metadata).catch(
      (error) => {
        this.options.diagnostic?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      },
    );
  }
  scope(owner: string, value: DigestScope): void {
    if (this.#stop) return;
    this.#scopes.set(owner, structuredClone(value));
    if (this.#worker) this.#post({ t: "scope", owner, ...value });
  }
  release(owner: string): void {
    for (const controller of this.#readOwners.get(owner) ?? []) {
      controller.abort(
        new DOMException("Provider read released", "AbortError"),
      );
    }
    this.#readOwners.delete(owner);
    this.#scopes.delete(owner);
    this.#interactive.delete(owner);
    if (this.#worker && !this.#stop) {
      this.#post({ t: "scope", owner, sessions: [], released: true });
      this.#post({ t: "interactive", owner, active: false });
    }
  }
  interactive(owner: string, active: boolean): void {
    if (this.#stop) return;
    if (active) this.#interactive.add(owner);
    else this.#interactive.delete(owner);
    if (this.#worker) this.#post({ t: "interactive", owner, active });
  }
  requested(): void {
    if (this.#stop) return;
    this.#requestedAt = performance.now();
    if (this.#worker) this.#post({ t: "requested", elapsed: 0 });
  }
  stop(): Promise<void> {
    return this.#stop ??= this.#close();
  }
  async #close(): Promise<void> {
    // Retire worker/caller authority synchronously, then join independent owners.
    const worker = this.#closeWorker();
    const adapter = this.#adapterArea?.close();
    this.#adapterArea = undefined;
    const results = await Promise.allSettled([worker, adapter]);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    );
    if (errors.length === 1) throw errors[0];
    if (errors.length) {
      throw new AggregateError(errors, "Digest bridge cleanup failed");
    }
  }
  async #closeWorker(): Promise<void> {
    const released = new ReaderGenerationEnded("Digest bridge stopped");
    this.#opening?.abort(released);
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#running = false;
    if (this.#replacement) await this.#replacement;
    // Retire caller authority immediately; joining worker cleanup must not leave
    // startup or other read gates able to resolve from a late accepted frame.
    for (const pending of this.#pending.values()) pending.reject(released);
    this.#pending.clear();
    for (
      const value of [...this.#deletions.values(), ...this.#deleting.values()]
    ) value.done.reject(released);
    this.#deletions.clear();
    this.#deleting.clear();
    this.#intents.clear();
    if (!this.#worker) return;
    for (const shared of this.#shared.values()) {
      shared.controller.abort(released);
    }
    this.#shared.clear();
    const worker = this.#worker;
    const gate = Promise.withResolvers<void>();
    const id = this.#post({ t: "stop" });
    this.#pending.set(id, {
      receive: (message) => {
        if (message.t === "stopped") {
          this.#pending.delete(id);
          if (message.error) {
            this.options.diagnostic?.(new Error(message.error));
          }
          gate.resolve();
        }
      },
      reject: gate.reject,
    });
    try {
      if (await joinReaderWorker(gate.promise, worker) === "terminated") {
        this.options.diagnostic?.(
          new Error("Digest worker shutdown timed out"),
        );
      }
    } catch (error) {
      if (this.#worker === worker) {
        this.options.diagnostic?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      throw error;
    } finally {
      this.#worker = undefined;
      this.#running = false;
      for (const timer of this.#timers) clearTimeout(timer);
      this.#timers.clear();
      for (const pending of this.#pending.values()) pending.reject(released);
      this.#pending.clear();
      this.#dirty.clear();
      this.#fineKeys = 0;
      this.#sequences.clear();
      this.#scopes.clear();
      this.#interactive.clear();
    }
  }
}

function digestMetadataChanged(
  next: SessionMetadata,
  previous?: SessionMetadata,
): boolean {
  if (!previous) return true;
  return next.parentID !== previous.parentID ||
    next.directory !== previous.directory ||
    next.projectID !== previous.projectID ||
    next.title !== previous.title ||
    next.timeCreated !== previous.timeCreated ||
    next.timeUpdated !== previous.timeUpdated ||
    next.archived !== previous.archived ||
    next.checkoutRoot !== previous.checkoutRoot ||
    next.agent !== previous.agent ||
    next.status !== previous.status ||
    next.activity?.terminal !== previous.activity?.terminal ||
    next.activity?.runID !== previous.activity?.runID;
}

function nativeScalarMetadata(row: SessionMetadata): SessionMetadata {
  return {
    ...row,
    status: "idle",
    retry: undefined,
    activity: undefined,
    activityAuthority: undefined,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}
