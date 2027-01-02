// SPDX-License-Identifier: LGPL-3.0-only
/** Off-thread SQLite WAL checkpoint policy, protocol and lifecycle controller. */
import { type StorageProblem, storageProblem } from "./availability.ts";
import { resolve } from "@std/path";

export const DEFAULT_CHECKPOINT_FRAMES = 1000;
export const DEFAULT_TRUNCATE_FRAMES = 4096;
export const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_IDLE_MS = 100;
export const DEFAULT_IDLE_TRUNCATE_MS = 500;
export const DEFAULT_BACKPRESSURE_FRAMES = 32768;
export const DEFAULT_BACKPRESSURE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_IDLE_RETRIES = 16;

export interface CheckpointConfig {
  readonly allowOnlineTruncate: boolean;
  readonly checkpointFrames: number;
  readonly truncateFrames: number;
  readonly journalSizeLimitBytes: number;
  readonly idleMs: number;
  readonly idleTruncateMs: number;
  readonly backpressureFrames: number;
  readonly backpressureBytes: number;
  readonly maxIdleRetries: number;
}

export interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface WalObservation extends CheckpointRow {
  readonly walBytes: number;
}

export interface CheckpointStats {
  passiveCalls: number;
  truncateCalls: number;
  passiveBusyCount: number;
  truncateBusyCount: number;
  backpressureCount: number;
  framesCheckpointed: number;
  totalCheckpointMs: number;
  maxCheckpointMs: number;
  peakWalBytes: number;
  peakLogFrames: number;
  lastLogFrames: number;
  lastCheckpointedFrames: number;
  lastWalBytes: number;
}

export interface CheckpointReadyInfo {
  readonly sqliteVersion: string;
  readonly supportsNoop: boolean;
  readonly pageSize: number;
}

export interface CheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly walBytes: number;
  readonly stats: CheckpointStats;
}

export interface CheckpointDrainResult {
  readonly log: number;
  readonly checkpointed: number;
  readonly walBytes: number;
  readonly stats: CheckpointStats;
}

export interface CheckpointPlan {
  readonly runPassive: boolean;
  readonly backpressure: boolean;
  readonly oversized: boolean;
  readonly uncheckpointed: number;
}

export type CheckpointWorkerIn =
  | {
    readonly type: "init";
    readonly dbPath: string;
    readonly config: CheckpointConfig;
  }
  | {
    readonly type: "check";
    readonly sequence: number;
    readonly force?: boolean;
  }
  | {
    readonly type: "drain";
    readonly sequence: number;
  };

export type CheckpointWorkerOut =
  | {
    readonly type: "ready";
    readonly sqliteVersion: string;
    readonly supportsNoop: boolean;
    readonly pageSize: number;
  }
  | {
    readonly type: "checkpoint";
    readonly sequence: number;
    readonly busy: number;
    readonly log: number;
    readonly checkpointed: number;
    readonly walBytes: number;
    readonly stats: CheckpointStats;
  }
  | {
    readonly type: "drained";
    readonly sequence: number;
    readonly log: number;
    readonly checkpointed: number;
    readonly walBytes: number;
    readonly stats: CheckpointStats;
  }
  | {
    readonly type: "error";
    readonly sequence?: number;
    readonly message: string;
    readonly problem?: StorageProblem;
  };

export interface CheckpointWorkerError {
  readonly error: Error;
  readonly fatal: boolean;
  readonly problem?: StorageProblem;
}

/** Serializes a worker error while preserving driver-level storage classification. */
export function serializeCheckpointError(
  error: unknown,
  sequence?: number,
): Extract<CheckpointWorkerOut, { type: "error" }> {
  const message = error instanceof Error ? error.message : String(error);
  const problem = storageProblem(error);
  return {
    type: "error",
    ...(sequence !== undefined ? { sequence } : {}),
    message,
    ...(problem ? { problem } : {}),
  };
}

export function createCheckpointStats(): CheckpointStats {
  return {
    passiveCalls: 0,
    truncateCalls: 0,
    passiveBusyCount: 0,
    truncateBusyCount: 0,
    backpressureCount: 0,
    framesCheckpointed: 0,
    totalCheckpointMs: 0,
    maxCheckpointMs: 0,
    peakWalBytes: 0,
    peakLogFrames: 0,
    lastLogFrames: 0,
    lastCheckpointedFrames: 0,
    lastWalBytes: 0,
  };
}

/** PRAGMA wal_checkpoint(NOOP) was introduced in SQLite 3.51.0. */
export function supportsWalNoop(sqliteVersion: string): boolean {
  const parts = sqliteVersion.trim().split(".");
  const major = Number(parts[0]);
  const minor = Number(parts[1] ?? "0");
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0) {
    return false;
  }
  return major > 3 || (major === 3 && minor >= 51);
}

/** WAL format: 32-byte header followed by (pageSize + 24)-byte frames. */
export function estimateWalFrames(walBytes: number, pageSize: number): number {
  if (!Number.isFinite(walBytes) || walBytes <= 32) return 0;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return 0;
  return Math.floor((walBytes - 32) / (pageSize + 24));
}

export function parseCheckpointRow(
  row: Record<string, unknown> | undefined,
): CheckpointRow {
  return {
    busy: Number(row?.busy ?? 0),
    log: Number(row?.log ?? 0),
    checkpointed: Number(row?.checkpointed ?? 0),
  };
}

export function checkpointedFrameDelta(
  previous: number,
  current: number,
): number {
  if (current <= 0) return 0;
  return current >= previous ? current - previous : current;
}

export function shouldSpawnCheckpointWorker(
  dbPath: string,
  journalMode: string,
  enabled?: boolean,
): boolean {
  if (!enabled) return false;
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:")) {
    return false;
  }
  return journalMode.trim().toLowerCase() === "wal";
}

function positiveInt(
  value: number | undefined,
  fallback: number,
  name: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`Invalid ${name}`);
  }
  return resolved;
}

function nonNegativeInt(
  value: number | undefined,
  fallback: number,
  name: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new TypeError(`Invalid ${name}`);
  }
  return resolved;
}

export function resolveCheckpointConfig(
  config?: Partial<CheckpointConfig>,
): CheckpointConfig {
  return {
    allowOnlineTruncate: config?.allowOnlineTruncate ?? false,
    checkpointFrames: positiveInt(
      config?.checkpointFrames,
      DEFAULT_CHECKPOINT_FRAMES,
      "checkpointFrames",
    ),
    truncateFrames: positiveInt(
      config?.truncateFrames,
      DEFAULT_TRUNCATE_FRAMES,
      "truncateFrames",
    ),
    journalSizeLimitBytes: nonNegativeInt(
      config?.journalSizeLimitBytes,
      DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
      "journalSizeLimitBytes",
    ),
    idleMs: positiveInt(config?.idleMs, DEFAULT_IDLE_MS, "idleMs"),
    idleTruncateMs: positiveInt(
      config?.idleTruncateMs,
      DEFAULT_IDLE_TRUNCATE_MS,
      "idleTruncateMs",
    ),
    backpressureFrames: positiveInt(
      config?.backpressureFrames,
      DEFAULT_BACKPRESSURE_FRAMES,
      "backpressureFrames",
    ),
    backpressureBytes: nonNegativeInt(
      config?.backpressureBytes,
      DEFAULT_BACKPRESSURE_BYTES,
      "backpressureBytes",
    ),
    maxIdleRetries: nonNegativeInt(
      config?.maxIdleRetries,
      DEFAULT_MAX_IDLE_RETRIES,
      "maxIdleRetries",
    ),
  };
}

function isOversized(walBytes: number, limitBytes: number): boolean {
  return limitBytes > 0 && walBytes >= limitBytes;
}

function isBackpressure(
  state: WalObservation,
  config: CheckpointConfig,
): boolean {
  return state.log >= config.backpressureFrames ||
    isOversized(state.walBytes, config.backpressureBytes);
}

export function evaluateCheckpointAction(
  state: WalObservation,
  config: CheckpointConfig,
  supportsNoop: boolean,
  force: boolean,
): CheckpointPlan {
  const oversized = isOversized(state.walBytes, config.journalSizeLimitBytes);
  const backpressure = isBackpressure(state, config);
  const uncheckpointed = supportsNoop
    ? Math.max(0, state.log - state.checkpointed)
    : state.log;
  const needsWork = !supportsNoop || uncheckpointed > 0;
  const runPassive = force ||
    uncheckpointed >= config.checkpointFrames ||
    ((backpressure || oversized) && (config.allowOnlineTruncate || needsWork));
  return { runPassive, backpressure, oversized, uncheckpointed };
}

export function shouldTruncateWal(
  state: WalObservation,
  config: CheckpointConfig,
  isIdle = false,
): boolean {
  if (!config.allowOnlineTruncate || !isIdle) return false;
  const oversized = isOversized(state.walBytes, config.journalSizeLimitBytes);
  const backpressure = isBackpressure(state, config);
  const wantsTruncate = state.log >= config.truncateFrames || oversized ||
    backpressure;
  return wantsTruncate && (state.checkpointed >= state.log || backpressure);
}

export function nextIdleRetryDelay(
  state: WalObservation,
  config: CheckpointConfig,
  retriesUsed: number,
  isIdle = false,
): number | undefined {
  const oversized = isOversized(state.walBytes, config.journalSizeLimitBytes);
  const backpressure = isBackpressure(state, config);
  const uncheckpointed = Math.max(0, state.log - state.checkpointed);
  const needsRetry = config.allowOnlineTruncate
    ? backpressure || oversized ||
      state.log >= config.truncateFrames ||
      uncheckpointed >= config.checkpointFrames
    : uncheckpointed > 0 && (
      uncheckpointed >= config.checkpointFrames ||
      backpressure ||
      oversized ||
      state.busy > 0
    );
  if (!needsRetry || retriesUsed >= config.maxIdleRetries) return undefined;
  if (config.allowOnlineTruncate && !isIdle) return config.idleTruncateMs;
  return backpressure
    ? Math.max(10, Math.floor(config.idleMs / 4))
    : config.idleMs;
}

export interface CheckpointLease {
  readonly controller: WalCheckpointController;
  release(): Promise<CheckpointDrainResult | undefined>;
}

interface SharedCheckpointEntry {
  controller: WalCheckpointController;
  config: CheckpointConfig;
  refs: number;
  errorListeners: Map<symbol, (failure: CheckpointWorkerError) => void>;
}

/** Connections to one file borrow one process-local checkpoint owner. */
export class SharedCheckpointRegistry {
  readonly #entries = new Map<string, SharedCheckpointEntry>();

  acquire(
    dbPath: string,
    config?: Partial<CheckpointConfig>,
    diagnostic?: (message: string) => void,
    onError?: (failure: CheckpointWorkerError) => void,
  ): CheckpointLease {
    const key = resolve(dbPath);
    const requested = config === undefined
      ? undefined
      : resolveCheckpointConfig(config);
    const listenerKey = onError ? Symbol() : undefined;
    let entry = this.#entries.get(key);
    if (entry && !entry.controller.isClosed) {
      if (
        requested && JSON.stringify(requested) !== JSON.stringify(entry.config)
      ) {
        diagnostic?.(
          `WAL checkpoint config conflict for ${key}: reusing active owner config`,
        );
      }
      entry.refs++;
      if (listenerKey && onError) {
        entry.errorListeners.set(listenerKey, onError);
      }
    } else {
      const resolved = requested ?? resolveCheckpointConfig();
      const created: SharedCheckpointEntry = {
        config: resolved,
        refs: 1,
        errorListeners: new Map(
          listenerKey && onError ? [[listenerKey, onError]] : [],
        ),
        controller: new WalCheckpointController(
          key,
          resolved,
          diagnostic,
          (failure) => {
            if (this.#entries.get(key) === created) this.#entries.delete(key);
            for (const listener of [...created.errorListeners.values()]) {
              try {
                listener(failure);
              } catch (error) {
                console.error("Checkpoint error listener failed", error);
              }
            }
          },
        ),
      };
      entry = created;
      this.#entries.set(key, entry);
    }
    const acquired = entry;
    let released: Promise<CheckpointDrainResult | undefined> | undefined;
    return {
      controller: acquired.controller,
      release: () => {
        if (released) return released;
        if (listenerKey) acquired.errorListeners.delete(listenerKey);
        acquired.refs--;
        if (acquired.refs <= 0) {
          if (this.#entries.get(key) === acquired) this.#entries.delete(key);
          released = acquired.controller.drain();
        } else {
          released = Promise.resolve(undefined);
        }
        return released;
      },
    };
  }
}

export const sharedCheckpoints = new SharedCheckpointRegistry();

/** Coalesced controller for one background WAL checkpoint worker. */
export class WalCheckpointController {
  readonly config: CheckpointConfig;
  readonly #dbPath: string;
  readonly #diagnostic?: (message: string) => void;
  readonly #onError?: (failure: CheckpointWorkerError) => void;
  readonly #createWorker?: () => Worker;
  #worker?: Worker;
  #onUnexpectedClose?: () => void;
  #ready = false;
  #readyInfo?: CheckpointReadyInfo;
  #readyWaiters: PromiseWithResolvers<CheckpointReadyInfo>[] = [];
  #inFlight = false;
  #queuedCheck = false;
  #queuedForce = false;
  #nextSequence = 1;
  #checkWaiters = new Map<number, PromiseWithResolvers<CheckpointResult>[]>();
  #nextCheckWaiters: PromiseWithResolvers<CheckpointResult>[] = [];
  #drainWaiter?: {
    sequence: number;
    gate: PromiseWithResolvers<CheckpointDrainResult>;
  };
  #draining?: Promise<CheckpointDrainResult | undefined>;
  #closed = false;
  #failed = false;
  #lastStats?: CheckpointStats;

  constructor(
    dbPath: string,
    config?: Partial<CheckpointConfig>,
    diagnostic?: (message: string) => void,
    onError?: (failure: CheckpointWorkerError) => void,
    createWorker?: () => Worker,
  ) {
    this.#dbPath = dbPath;
    this.config = resolveCheckpointConfig(config);
    this.#diagnostic = diagnostic;
    this.#onError = onError;
    this.#createWorker = createWorker;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get lastStats(): CheckpointStats | undefined {
    return this.#lastStats ? { ...this.#lastStats } : undefined;
  }

  /** Called synchronously after COMMIT; coalesces to at most 1 in-flight check. */
  notifyCommit(): void {
    if (this.#closed || this.#draining) return;
    if (!this.#ensureWorker()) return;
    if (!this.#ready || this.#inFlight) {
      this.#queuedCheck = true;
      return;
    }
    this.#dispatchCheck(false);
  }

  ready(): Promise<CheckpointReadyInfo> {
    if (this.#readyInfo) return Promise.resolve(this.#readyInfo);
    if (this.#closed || this.#draining) {
      return Promise.reject(new Error("Checkpoint worker is closed"));
    }
    if (!this.#ensureWorker()) {
      return Promise.reject(new Error("Checkpoint worker failed to start"));
    }
    const gate = Promise.withResolvers<CheckpointReadyInfo>();
    this.#readyWaiters.push(gate);
    return gate.promise;
  }

  check(force = false): Promise<CheckpointResult> {
    if (this.#closed || this.#draining) {
      return Promise.reject(new Error("Checkpoint worker is closed"));
    }
    if (!this.#ensureWorker()) {
      return Promise.reject(new Error("Checkpoint worker failed to start"));
    }
    const gate = Promise.withResolvers<CheckpointResult>();
    if (!this.#ready || this.#inFlight) {
      this.#queuedCheck = true;
      if (force) this.#queuedForce = true;
      this.#nextCheckWaiters.push(gate);
      return gate.promise;
    }
    this.#dispatchCheck(force, [gate]);
    return gate.promise;
  }

  drain(): Promise<CheckpointDrainResult | undefined> {
    return this.#draining ??= this.#drain();
  }

  async #drain(): Promise<CheckpointDrainResult | undefined> {
    if (this.#closed) return undefined;
    const worker = this.#worker;
    if (!worker) {
      this.#closed = true;
      return undefined;
    }
    const sequence = this.#nextSequence++;
    const gate = Promise.withResolvers<CheckpointDrainResult>();
    this.#drainWaiter = { sequence, gate };
    if (this.#ready) {
      this.#post(worker, { type: "drain", sequence });
    }
    try {
      return await gate.promise;
    } finally {
      this.#drainWaiter = undefined;
      // "drained" is sent only after the worker closes its SQLite connection.
      // The healthy worker exits itself; forced termination is for failure only.
      this.#closed = true;
      this.#detachWorker();
      this.#rejectPending(new Error("Checkpoint worker closed"));
    }
  }

  /** A failed worker cannot participate in the drain protocol. */
  #terminate(error: Error): void {
    this.#closed = true;
    this.#detachWorker(true);
    this.#rejectPending(error);
  }

  #detachWorker(terminate = false): void {
    const worker = this.#worker;
    const onClose = this.#onUnexpectedClose;
    this.#worker = undefined;
    this.#onUnexpectedClose = undefined;
    this.#ready = false;
    this.#inFlight = false;
    this.#queuedCheck = false;
    this.#queuedForce = false;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      if (onClose) worker.removeEventListener("close", onClose);
      if (terminate) worker.terminate();
    }
  }

  #ensureWorker(): Worker | undefined {
    if (this.#closed || this.#draining) return undefined;
    if (this.#worker) return this.#worker;
    const worker = this.#worker = this.#createWorker
      ? this.#createWorker()
      : new Worker(
        new URL("./checkpoint-worker.ts", import.meta.url),
        { type: "module", name: "otk-wal-checkpoint" },
      );
    worker.onmessage = ({ data }: MessageEvent<CheckpointWorkerOut>) => {
      this.#receive(worker, data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.#fail(event.message || "WAL checkpoint worker failed");
    };
    worker.onmessageerror = () => {
      this.#fail("Invalid WAL checkpoint worker reply");
    };
    const onClose = this.#onUnexpectedClose = () => {
      if (worker === this.#worker && !this.#closed) {
        this.#fail("WAL checkpoint worker exited unexpectedly");
      }
    };
    worker.addEventListener("close", onClose);
    this.#post(worker, {
      type: "init",
      dbPath: this.#dbPath,
      config: this.config,
    });
    return this.#worker;
  }

  #post(worker: Worker, message: CheckpointWorkerIn): void {
    try {
      worker.postMessage(message);
    } catch (error) {
      this.#fail(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  #dispatchCheck(
    force: boolean,
    waiters: PromiseWithResolvers<CheckpointResult>[] = [],
  ): void {
    const worker = this.#worker;
    if (!worker || this.#closed) return;
    const sequence = this.#nextSequence++;
    this.#inFlight = true;
    if (waiters.length) this.#checkWaiters.set(sequence, waiters);
    this.#post(worker, { type: "check", sequence, force });
  }

  #receive(worker: Worker, msg: CheckpointWorkerOut): void {
    if (worker !== this.#worker) return;
    if (msg.type === "ready") {
      this.#ready = true;
      this.#readyInfo = {
        sqliteVersion: msg.sqliteVersion,
        supportsNoop: msg.supportsNoop,
        pageSize: msg.pageSize,
      };
      for (const gate of this.#readyWaiters) gate.resolve(this.#readyInfo);
      this.#readyWaiters = [];
      if (this.#drainWaiter) {
        this.#post(worker, {
          type: "drain",
          sequence: this.#drainWaiter.sequence,
        });
        return;
      }
      this.#flushQueued();
      return;
    }
    if (msg.type === "checkpoint") {
      this.#lastStats = msg.stats;
      this.#inFlight = false;
      const waiters = this.#checkWaiters.get(msg.sequence);
      if (waiters) {
        this.#checkWaiters.delete(msg.sequence);
        const result: CheckpointResult = {
          busy: msg.busy,
          log: msg.log,
          checkpointed: msg.checkpointed,
          walBytes: msg.walBytes,
          stats: msg.stats,
        };
        for (const gate of waiters) gate.resolve(result);
      }
      if (!this.#drainWaiter) this.#flushQueued();
      return;
    }
    if (msg.type === "drained") {
      this.#lastStats = msg.stats;
      const waiter = this.#drainWaiter;
      this.#drainWaiter = undefined;
      if (waiter && waiter.sequence === msg.sequence) {
        waiter.gate.resolve({
          log: msg.log,
          checkpointed: msg.checkpointed,
          walBytes: msg.walBytes,
          stats: msg.stats,
        });
      }
      return;
    }
    if (msg.type === "error") {
      this.#fail(msg.message, msg.problem);
    }
  }

  #flushQueued(): void {
    if (!this.#queuedCheck || this.#inFlight || this.#closed || !this.#ready) {
      return;
    }
    const force = this.#queuedForce;
    const waiters = this.#nextCheckWaiters;
    this.#queuedCheck = false;
    this.#queuedForce = false;
    this.#nextCheckWaiters = [];
    this.#dispatchCheck(force, waiters);
  }

  #fail(message: string, problem?: StorageProblem): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#closed = true;
    this.#diagnostic?.(`WAL checkpoint worker failed: ${message}`);
    const error = new Error(message);
    this.#terminate(error);
    try {
      this.#onError?.({
        error,
        fatal: true,
        ...(problem ? { problem } : {}),
      });
    } finally {
      this.#rejectPending(error);
    }
  }

  #rejectPending(error: Error): void {
    for (const gate of this.#readyWaiters) gate.reject(error);
    this.#readyWaiters = [];
    for (const waiters of this.#checkWaiters.values()) {
      for (const gate of waiters) gate.reject(error);
    }
    this.#checkWaiters.clear();
    for (const gate of this.#nextCheckWaiters) gate.reject(error);
    this.#nextCheckWaiters = [];
    if (this.#drainWaiter) {
      const waiter = this.#drainWaiter;
      this.#drainWaiter = undefined;
      waiter.gate.reject(error);
    }
  }
}
