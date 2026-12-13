// SPDX-License-Identifier: LGPL-3.0-only
/** Off-thread SQLite WAL checkpoint policy, protocol and lifecycle controller. */

export const DEFAULT_CHECKPOINT_FRAMES = 1000;
export const DEFAULT_TRUNCATE_FRAMES = 4096;
export const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_IDLE_MS = 100;
export const DEFAULT_BACKPRESSURE_FRAMES = 32768;
export const DEFAULT_BACKPRESSURE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_IDLE_RETRIES = 16;

export interface CheckpointConfig {
  readonly checkpointFrames: number;
  readonly truncateFrames: number;
  readonly journalSizeLimitBytes: number;
  readonly idleMs: number;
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
  };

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
  const runPassive = force || backpressure || oversized ||
    uncheckpointed >= config.checkpointFrames;
  return { runPassive, backpressure, oversized, uncheckpointed };
}

export function shouldTruncateWal(
  state: WalObservation,
  config: CheckpointConfig,
): boolean {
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
): number | undefined {
  const oversized = isOversized(state.walBytes, config.journalSizeLimitBytes);
  const backpressure = isBackpressure(state, config);
  const needsRetry = backpressure || oversized ||
    state.log >= config.truncateFrames ||
    Math.max(0, state.log - state.checkpointed) >= config.checkpointFrames;
  if (!needsRetry || retriesUsed >= config.maxIdleRetries) return undefined;
  return backpressure
    ? Math.max(10, Math.floor(config.idleMs / 4))
    : config.idleMs;
}

/** Coalesced controller for one background WAL checkpoint worker. */
export class WalCheckpointController {
  readonly config: CheckpointConfig;
  readonly #dbPath: string;
  readonly #diagnostic?: (message: string) => void;
  #worker?: Worker;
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
  #lastStats?: CheckpointStats;

  constructor(
    dbPath: string,
    config?: Partial<CheckpointConfig>,
    diagnostic?: (message: string) => void,
  ) {
    this.#dbPath = dbPath;
    this.config = resolveCheckpointConfig(config);
    this.#diagnostic = diagnostic;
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
      this.terminate();
    }
  }

  /** Synchronous termination fallback so sync db.close() never leaks workers. */
  terminate(): void {
    this.#closed = true;
    const worker = this.#worker;
    this.#worker = undefined;
    this.#ready = false;
    this.#inFlight = false;
    this.#queuedCheck = false;
    this.#queuedForce = false;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    }
    const closed = new Error("Checkpoint worker closed");
    this.#rejectPending(closed);
  }

  #ensureWorker(): Worker | undefined {
    if (this.#closed || this.#draining) return undefined;
    if (this.#worker) return this.#worker;
    const worker = this.#worker = new Worker(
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
      this.#diagnostic?.(`WAL checkpoint error: ${msg.message}`);
      const error = new Error(msg.message);
      if (msg.sequence !== undefined) {
        if (this.#drainWaiter?.sequence === msg.sequence) {
          const waiter = this.#drainWaiter;
          this.#drainWaiter = undefined;
          waiter.gate.reject(error);
          this.terminate();
          return;
        }
        this.#inFlight = false;
        const waiters = this.#checkWaiters.get(msg.sequence);
        if (waiters) {
          this.#checkWaiters.delete(msg.sequence);
          for (const gate of waiters) gate.reject(error);
        }
        if (!this.#drainWaiter) this.#flushQueued();
        return;
      }
      if (!this.#ready) this.#fail(msg.message);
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

  #fail(message: string): void {
    this.#diagnostic?.(`WAL checkpoint worker failed: ${message}`);
    const error = new Error(message);
    const worker = this.#worker;
    this.#worker = undefined;
    this.#ready = false;
    this.#inFlight = false;
    this.#queuedCheck = false;
    this.#queuedForce = false;
    this.#closed = true;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    }
    this.#rejectPending(error);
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
