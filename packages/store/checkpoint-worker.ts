// SPDX-License-Identifier: LGPL-3.0-only
/** Background SQLite WAL checkpoint worker: PASSIVE off-thread + non-blocking TRUNCATE. */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openCheckpointConnection } from "./sqlite.ts";
import {
  type CheckpointConfig,
  checkpointedFrameDelta,
  type CheckpointWorkerIn,
  type CheckpointWorkerOut,
  createCheckpointStats,
  estimateWalFrames,
  evaluateCheckpointAction,
  nextIdleRetryDelay,
  parseCheckpointRow,
  resolveCheckpointConfig,
  serializeCheckpointError,
  shouldTruncateWal,
  supportsWalNoop,
  type WalObservation,
} from "./wal-checkpoint.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<CheckpointWorkerIn>) => void) | null;
  postMessage(message: CheckpointWorkerOut): void;
  close(): void;
}

const workerSelf = globalThis as unknown as WorkerScope;
const BUSY_TIMEOUT_MS = 5000;

let db: DatabaseSync | undefined;
let dbPath = "";
let config: CheckpointConfig = resolveCheckpointConfig();
let pageSize = 4096;
let supportsNoop = false;
let noopStmt: StatementSync | undefined;
let passiveStmt: StatementSync | undefined;
let truncateStmt: StatementSync | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let idleRetries = 0;
let prevCheckpointed = 0;
let lastAttemptedLog = -1;
let lastAttemptedCheckpointed = -1;
const stats = createCheckpointStats();

function readWalBytes(): number {
  try {
    return Deno.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

function clearIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function recordDuration(elapsedMs: number): void {
  stats.totalCheckpointMs += elapsedMs;
  if (elapsedMs > stats.maxCheckpointMs) stats.maxCheckpointMs = elapsedMs;
}

function observeWal(): WalObservation {
  const walBytes = readWalBytes();
  if (walBytes > stats.peakWalBytes) stats.peakWalBytes = walBytes;
  if (supportsNoop && noopStmt) {
    const row = parseCheckpointRow(
      noopStmt.get() as Record<string, unknown> | undefined,
    );
    if (row.log > stats.peakLogFrames) stats.peakLogFrames = row.log;
    return { ...row, walBytes };
  }
  const log = estimateWalFrames(walBytes, pageSize);
  if (log > stats.peakLogFrames) stats.peakLogFrames = log;
  const checkpointed = Math.min(stats.lastCheckpointedFrames, log);
  return { busy: 0, log, checkpointed, walBytes };
}

function runPassive(): WalObservation {
  const t0 = performance.now();
  const row = parseCheckpointRow(
    passiveStmt!.get() as Record<string, unknown> | undefined,
  );
  recordDuration(performance.now() - t0);
  stats.passiveCalls++;
  if (row.busy > 0) stats.passiveBusyCount++;
  stats.framesCheckpointed += checkpointedFrameDelta(
    prevCheckpointed,
    row.checkpointed,
  );
  prevCheckpointed = row.checkpointed;
  if (row.log > stats.peakLogFrames) stats.peakLogFrames = row.log;
  return { ...row, walBytes: readWalBytes() };
}

function runTruncate(fallback: WalObservation): WalObservation {
  db!.exec("PRAGMA busy_timeout = 0;");
  const t0 = performance.now();
  let row = {
    busy: fallback.busy,
    log: fallback.log,
    checkpointed: fallback.checkpointed,
  };
  try {
    row = parseCheckpointRow(
      truncateStmt!.get() as Record<string, unknown> | undefined,
    );
  } finally {
    db!.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  }
  recordDuration(performance.now() - t0);
  stats.truncateCalls++;
  if (row.busy > 0) stats.truncateBusyCount++;
  prevCheckpointed = row.checkpointed;
  return { ...row, walBytes: readWalBytes() };
}

function runCheck(
  sequence: number,
  force: boolean,
  isIdle: boolean,
): void {
  if (!db || !passiveStmt || !truncateStmt) return;
  clearIdleTimer();
  if (!isIdle) idleRetries = 0;

  let state = observeWal();
  const plan = evaluateCheckpointAction(state, config, supportsNoop, force);
  if (plan.backpressure) stats.backpressureCount++;
  const unchangedPinned = !force && supportsNoop &&
    !config.allowOnlineTruncate &&
    state.log === lastAttemptedLog &&
    state.checkpointed === lastAttemptedCheckpointed &&
    state.checkpointed < state.log;
  if (plan.runPassive && !unchangedPinned) {
    const beforeCheckpointed = state.checkpointed;
    state = runPassive();
    if (
      state.checkpointed >= state.log || state.checkpointed > beforeCheckpointed
    ) {
      lastAttemptedLog = -1;
      lastAttemptedCheckpointed = -1;
    } else {
      lastAttemptedLog = state.log;
      lastAttemptedCheckpointed = state.checkpointed;
    }
  }
  if (shouldTruncateWal(state, config, isIdle)) state = runTruncate(state);

  stats.lastLogFrames = state.log;
  stats.lastCheckpointedFrames = state.checkpointed;
  stats.lastWalBytes = state.walBytes;
  if (state.walBytes > stats.peakWalBytes) stats.peakWalBytes = state.walBytes;

  const delay = nextIdleRetryDelay(state, config, idleRetries, isIdle);
  if (delay !== undefined) {
    idleRetries++;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      try {
        runCheck(0, true, true);
      } catch (err) {
        workerSelf.postMessage(serializeCheckpointError(err));
      }
    }, delay);
  } else {
    idleRetries = 0;
  }

  if (sequence > 0) {
    workerSelf.postMessage({
      type: "checkpoint",
      sequence,
      busy: state.busy,
      log: state.log,
      checkpointed: state.checkpointed,
      walBytes: state.walBytes,
      stats: { ...stats },
    });
  }
}

workerSelf.onmessage = (event: MessageEvent<CheckpointWorkerIn>) => {
  const msg = event.data;
  try {
    if (msg.type === "init") {
      dbPath = msg.dbPath;
      config = resolveCheckpointConfig(msg.config);
      db = openCheckpointConnection(
        dbPath,
        BUSY_TIMEOUT_MS,
        config.journalSizeLimitBytes,
      );
      const verRow = db.prepare("SELECT sqlite_version() AS version").get() as
        | Record<string, unknown>
        | undefined;
      const sqliteVersion = String(verRow?.version ?? "0.0.0");
      supportsNoop = supportsWalNoop(sqliteVersion);
      const pageRow = db.prepare("PRAGMA page_size").get() as
        | Record<string, unknown>
        | undefined;
      pageSize = Number(pageRow?.page_size ?? 4096) || 4096;
      if (supportsNoop) noopStmt = db.prepare("PRAGMA wal_checkpoint(NOOP)");
      passiveStmt = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
      truncateStmt = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
      workerSelf.postMessage({
        type: "ready",
        sqliteVersion,
        supportsNoop,
        pageSize,
      });
      return;
    }
    if (msg.type === "check") {
      runCheck(msg.sequence, Boolean(msg.force), false);
      return;
    }
    if (msg.type === "drain") {
      clearIdleTimer();
      let finalState: WalObservation = {
        busy: 0,
        log: 0,
        checkpointed: 0,
        walBytes: readWalBytes(),
      };
      if (db && passiveStmt && truncateStmt) {
        finalState = runTruncate(runPassive());
        stats.lastLogFrames = finalState.log;
        stats.lastCheckpointedFrames = finalState.checkpointed;
        stats.lastWalBytes = finalState.walBytes;
        db.close();
        db = undefined;
        noopStmt = undefined;
        passiveStmt = undefined;
        truncateStmt = undefined;
      }
      workerSelf.postMessage({
        type: "drained",
        sequence: msg.sequence,
        log: finalState.log,
        checkpointed: finalState.checkpointed,
        walBytes: finalState.walBytes,
        stats: { ...stats },
      });
      workerSelf.close();
    }
  } catch (err) {
    workerSelf.postMessage(
      serializeCheckpointError(
        err,
        "sequence" in msg ? msg.sequence : undefined,
      ),
    );
  }
};
