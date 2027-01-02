// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DigestExecution,
  type DigestPublication,
  DigestScheduler,
  type ProviderReadKinds,
} from "@otk/harness";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  DigestDb,
  digestMigrations,
  DigestStore,
  digestTurnCursor,
  digestWorkerDbOptions,
  processStorage,
} from "@otk/store";
import { selectDigestProvider, type WorkerDigestSink } from "./providers.ts";
import { helperObservation } from "./helper-observation.ts";
import {
  admitPendingSession,
  canAdmitScopedWork,
  collectActiveScopedSessions,
  filterStillScopedSessions,
  resolveDirtyUpdated,
  selectScopedPendingRows,
  shouldAdmitScopedSession,
  shouldContinueScopedDrain,
} from "./scope-admission.ts";
import {
  persistedProjectIdentities,
  reconcileProjectEvidence,
} from "@otk/harness";
import type {
  NativeReadLane,
  ProviderReadCodec,
  ProviderReadCodecs,
  ProviderReaders,
} from "@otk/harness";
import {
  type DigestDelta,
  errorMessage,
  isCancellation,
  nativePermitWait,
  OperationFailure,
  preserveFailure,
  type SessionMetadata,
} from "@otk/protocol";
import type { FromWorker, ReaderDeliveries, ToWorker } from "./protocol.ts";
import type { ReaderReadInput } from "@otk/contract";
import { helper, snapshot, usage, write } from "./storage.ts";
import { digestRequestPriority, DigestRequests } from "./requests.ts";
import { sqliteBusy, sqliteRetry } from "./sqlite-lock.ts";
import {
  DigestReadGate,
  digestReadLane,
  isEssentialTurn,
} from "./read-gate.ts";
import {
  DigestPublicationOrder,
  type DigestPublicationReservation,
} from "./publication-order.ts";
import { attachDeliveryReceipts } from "./delivery-attach.ts";
import { DigestBatch } from "./batch.ts";
import { catalogRowProgress, DigestProgress } from "./progress.ts";
import { diagnosticsLog } from "../diagnostics-log.ts";
import { openProviderArea, providerAreaPath } from "./provider-area.ts";
import { ReaderExecution, resolveReader } from "./reader-execution.ts";
import { decideManagedInitialScanSettlement } from "./reader-settlement.ts";
import { openInstanceStorage } from "./reader-storage.ts";
import { readerReadCodec } from "./reader-read-codec.ts";
import { sessionFactToMetadata } from "../reports/bridge.ts";
import { hostedFailure } from "../reports/contract-failure.ts";
import {
  providerReadMember,
  readerDeliveryPatch,
  readProviderMember,
  readProviderUsage,
} from "./provider-reader.ts";
import {
  currentInstanceInventory,
  missingReaderSessions,
} from "./reader-inventory.ts";
import { ReaderCommitCoordinator } from "./reader-commit.ts";

let progress: DigestProgress | undefined;
let diagnostics = false;
let progressTimer: ReturnType<typeof setInterval> | undefined;
let storageTimer: ReturnType<typeof setInterval> | undefined;
let storageProbePending = false;
let stopStorage: (() => void) | undefined;
let nativeWaiting = 0;
let nativePermitsWaiting = 0;
let nativeUnavailable = false;
const nativeReads: Record<string, number> = {};

let run: string | undefined,
  db: DigestDb | undefined,
  providerDb: DigestDb | undefined,
  store: DigestStore | undefined;
let scheduler: DigestScheduler | undefined,
  requests: DigestRequests | undefined,
  sink: WorkerDigestSink | undefined;
let policy: Extract<ToWorker, { t: "start" }>["policy"];
let contractReader: ReaderExecution | undefined;
let startReaderInventory: ((readyEdge?: boolean) => void) | undefined;
let readerInventoryLifetime: AbortController | undefined;
let managedReader = false;
let readerReady = false;
const activeScopedSessions = new Map<string, readonly string[]>();
const pendingScopedSessions = new Set<string>();
let scopedAdmissionRunning = false;
let readerInitialRetryTimer: ReturnType<typeof setTimeout> | undefined;
function clearReaderInitialRetry(): void {
  if (readerInitialRetryTimer !== undefined) {
    clearTimeout(readerInitialRetryTimer);
    readerInitialRetryTimer = undefined;
  }
}
let helperOnMessages = false;
let readerMembers: ReadonlySet<string>;
let readerStorage: ReturnType<typeof openInstanceStorage> | undefined;
let readCodecs: ProviderReadCodecs = {};
let legacyReaders: ProviderReaders = {};
let isolatedReads: ReadonlySet<keyof ProviderReadKinds> | undefined;
const lifetime = new AbortController();
let wake: (() => void) | undefined,
  loop: Promise<void> | undefined,
  connection = 0;
const publicationCredit = { available: 1, waiting: new Set<() => void>() };
const replyCredit = { available: 1, waiting: new Set<() => void>() };
function replenishCredit(credit: typeof publicationCredit, amount: number) {
  credit.available += amount;
  for (const ready of credit.waiting) ready();
  credit.waiting.clear();
}
const execution = new AsyncLocalStorage<{
  signal: AbortSignal;
  turn: DigestExecution;
  promotion?: AbortSignal;
  catalogPublications?: Map<string, DigestPublicationReservation>;
  nativeReads?: Record<string, number>;
  headerRows?: { limit: number; rows: number }[];
  publishing?(): void;
  catalog?: boolean;
  admitted?(): void;
}>();
function wait<T>(readiness: Promise<T>): Promise<T> {
  return execution.getStore()?.turn.wait(readiness) ?? readiness;
}
function yieldChunk(
  signal = execution.getStore()?.signal ?? lifetime.signal,
): Promise<void> {
  return wait(sleep(0, signal));
}
const publicationOrder = new DigestPublicationOrder(
  wait,
  (signal, publish, reservation) =>
    wait(scheduler!.execute(
      (signal, turn) => execution.run({ signal, turn }, publish),
      signal,
      () => reservation.priority(),
      false,
      () => reservation.required(),
      true,
    )),
  () => scheduler?.reconsider(),
);
const publishedRevisions = new Map<string, number>();
const nativeReadsGate = new DigestReadGate(undefined, 1, {
  activity: 8,
  control: 4,
});
const servingReads = new Map<
  number,
  { controller: AbortController; release?: () => void }
>();
function releaseServing(id: number): void {
  const value = servingReads.get(id);
  if (!value) return;
  servingReads.delete(id);
  value.controller.abort();
  value.release?.();
}
function nativeWait<T>(
  readiness: Promise<T>,
  join = false,
  permitLane?: NativeReadLane,
): Promise<T> {
  if (permitLane) nativePermitsWaiting++;
  else nativeWaiting++;
  readiness = readiness.finally(() => {
    if (permitLane) nativePermitsWaiting--;
    else nativeWaiting--;
  });
  const turn = execution.getStore()?.turn;
  return turn
    ? (join ? turn.join(readiness) : turn.wait(readiness, "io"))
    : readiness;
}
let inventoryRevision = 0, inventoryComplete = 0;
let observedDuringScan: Set<string> | undefined;
let commitCoordinator: ReaderCommitCoordinator | undefined;
let starting: Promise<void> | undefined;
let batches: DigestBatch | undefined;
let cachedReplay:
  | { controller: AbortController; task: Promise<void> }
  | undefined;
let wakeGeneration = 0;
function post(value: FromWorker): void {
  globalThis.postMessage(value);
}
function requestTranscriptCoverage(
  sessionID: string,
  priority: "attention" | "background" = "background",
): void {
  const row = store!.summary([sessionID])[0];
  if (row?.deleted_at) return;
  if (row && !sink!.pending(sessionID)) return;
  // The scheduled scan hydrates a cold row under the worker's own lifetime.
  const identity = {
    provider: sink!.identity,
    sessionID,
    directory: row?.directory,
    updated: row?.time_updated ?? 0,
    ...(priority === "attention" ? { backfill: "high" as const } : {}),
  };
  admitPendingSession(scheduler!, identity, priority, false);
  kick();
}
function drainScopedPending(): void {
  if (
    scopedAdmissionRunning || !pendingScopedSessions.size ||
    !canAdmitScopedWork(managedReader, readerReady) ||
    !scheduler || !store || !sink || lifetime.signal.aborted
  ) return;
  scopedAdmissionRunning = true;
  let failed = false;
  void scheduler.execute(
    (signal, turn) =>
      execution.run({ signal, turn }, () =>
        sqliteRetry(
          async () => {
            while (pendingScopedSessions.size) {
              signal.throwIfAborted();
              if (!canAdmitScopedWork(managedReader, readerReady)) {
                pendingScopedSessions.clear();
                return;
              }
              const chunk = [...pendingScopedSessions].slice(0, policy.batch);
              const activeChunk = filterStillScopedSessions(
                chunk,
                activeScopedSessions,
              );
              const toAdmit = activeChunk.length
                ? selectScopedPendingRows(
                  store!.summary(activeChunk),
                  (id) => sink!.pending(id),
                )
                : [];
              // Delete only after SQLite reads succeed so SQLITE_BUSY retries re-read chunk.
              for (const id of chunk) pendingScopedSessions.delete(id);
              for (const row of toAdmit) {
                admitPendingSession(
                  scheduler!,
                  {
                    provider: sink!.identity,
                    sessionID: row.id,
                    directory: row.directory,
                    updated: row.time_updated,
                  },
                  "background",
                  false,
                );
              }
              if (pendingScopedSessions.size) await yieldChunk(signal);
            }
          },
          signal,
          policy,
          wait,
        )),
    lifetime.signal,
    "attention",
  ).catch((error) => {
    failed = true;
    if (!lifetime.signal.aborted && !isCancellation(error)) {
      post({
        t: "error",
        run: run!,
        id: 0,
        scope: "worker",
        message: errorMessage(error),
      });
    }
  }).finally(() => {
    scopedAdmissionRunning = false;
    if (
      shouldContinueScopedDrain(
        failed,
        pendingScopedSessions.size,
        canAdmitScopedWork(managedReader, readerReady),
        lifetime.signal.aborted,
      )
    ) {
      drainScopedPending();
    }
  });
}
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
async function send(
  value: FromWorker,
  signal = execution.getStore()?.signal ?? lifetime.signal,
): Promise<void> {
  if (value.t === "digest") {
    if (!batches) throw new Error("Digest publication queue is unavailable");
    await batches.append({
      sessionID: value.sessionID,
      revision: value.revision,
      part: value.part,
      last: value.last,
      ...(value.snapshot ? { snapshot: true as const } : {}),
      delta: value.delta,
    }, signal);
    return;
  }
  await sendRaw(value, signal);
}
async function sendRaw(
  value: FromWorker,
  signal = execution.getStore()?.signal ?? lifetime.signal,
): Promise<void> {
  const credit = value.t === "read.result" && value.replyCredit
    ? replyCredit
    : publicationCredit;
  while (credit.available < 1) {
    signal.throwIfAborted();
    await wait(
      new Promise<void>((resolve, reject) => {
        const abort = () => {
          credit.waiting.delete(ready);
          reject(signal.reason);
        };
        const ready = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
        credit.waiting.add(ready);
        signal.addEventListener("abort", abort, { once: true });
      }),
    );
  }
  signal.throwIfAborted();
  credit.available--;
  if (sink?.delivered && !(value.t === "catalog" && value.terminalInventory)) {
    value = attachDeliveryReceipts(value, sink.delivered.bind(sink));
  }
  post(value);
  // A completed publication is one bounded chunk, even when more credit is ready.
  await yieldChunk(signal);
}
/** Preserve the contribution's correlated input/result type across dynamic dispatch. */
async function publishRead<K extends keyof ProviderReadKinds>(
  message: { kind: K; input: ProviderReadKinds[K]["input"]; id: number },
  signal: AbortSignal,
): Promise<void> {
  const reader = legacyReaders[message.kind],
    codec =
      (message.kind === "reader.foreground"
        ? readerReadCodec
        : readCodecs[message.kind]) as ProviderReadCodec<K> | undefined;
  const hosted = readerMembers.has(providerReadMember(message.kind));
  if (!codec || message.kind !== "reader.foreground" && !hosted && !reader) {
    throw new Error("Provider read not selected");
  }
  function legacy(input = message.input) {
    if (!reader) throw new Error("Legacy provider read not selected");
    return reader(input, signal);
  }
  const turn = execution.getStore()!.turn;
  async function readMember(input: ReaderReadInput) {
    if (!readerMembers.has(input.member) || !contractReader) {
      return { served: false as const };
    }
    return await contractReader.read(input, signal, turn);
  }
  async function readProvider(input: ProviderReadKinds[K]["input"]) {
    return hosted
      ? await readProviderMember(
        message.kind,
        input,
        async function read(request) {
          const value = await contractReader!.read(request, signal, turn);
          if (!value.served) {
            throw new Error("Reader did not serve declared member");
          }
          return value.value;
        },
        () => legacy(input),
      )
      : await legacy(input);
  }
  const value = message.kind === "reader.foreground"
    ? await readMember(message.input as ReaderReadInput)
    : message.kind === "identity.batch" &&
        (message.input as ProviderReadKinds["identity.batch"]["input"])
          .persistedFirst
    ? await persistedProjectIdentities(
      db!.connection,
      (message.input as ProviderReadKinds["identity.batch"]["input"]).ids,
      policy.batch,
      (missing) =>
        readProvider(
          {
            ...(message.input as ProviderReadKinds["identity.batch"]["input"]),
            ids: [...missing],
            persistedFirst: false,
          } as ProviderReadKinds[K]["input"],
        ) as Promise<
          ProviderReadKinds["identity.batch"]["result"]
        >,
    )
    : await readProvider(message.input);
  signal.throwIfAborted();
  execution.getStore()?.publishing?.();
  const chunks = codec.chunks(
    value as ProviderReadKinds[K]["result"],
    policy.publishrows,
  )[Symbol.iterator]();
  let current = chunks.next(), part = 0;
  while (!current.done) {
    const next = chunks.next();
    // K correlates kind/value; the mapped wire union erases that generic witness.
    await send(
      {
        t: "read.result",
        run: run!,
        id: message.id,
        kind: message.kind,
        part: part++,
        last: !!next.done,
        value: current.value,
        replyCredit: codec.replyCredit,
      } as FromWorker,
      signal,
    );
    current = next;
  }
}

function readTurnUsage(id: string, turnID: string, signal: AbortSignal) {
  const turn = execution.getStore()!.turn;
  return readProviderUsage(id, turnID, function read(input) {
    return contractReader!.read(input, signal, turn);
  }, function revision() {
    return store!.summary([id])[0]?.revision ?? 0;
  });
}
function publish(value: DigestPublication): Promise<void> {
  return publishAll([value]);
}
/** The worker owns commit/publication batching: one credited catalog chunk per
 * bounded set, with digest parts appended to the existing publication batch. */
async function publishAll(
  values: readonly DigestPublication[],
): Promise<void> {
  for (const value of values) {
    if (value.delta.deleted) {
      progress?.remove(value.sessionID);
      continue;
    }
    progress?.update(
      value.sessionID,
      value.delta.summary.state === "ready",
      value.delta.summary.messageCount ?? 0,
      value.metadata?.directory,
    );
  }
  const context = execution.getStore();
  if (context?.catalogPublications) {
    for (const value of values) {
      if (!context.catalogPublications.has(value.sessionID)) {
        context.catalogPublications.set(
          value.sessionID,
          publicationOrder.reserve(value.sessionID),
        );
      }
    }
    return;
  }
  if (!values.length) return;
  const signal = context?.signal ?? lifetime.signal;
  await publicationOrder.reserveAll(
    values.map((value) => value.sessionID),
    context?.turn.priority ?? "attention",
  ).run(signal, async () => {
    // Publish only on change: a replay of committed state that this worker
    // already delivered at its revision is accounted for, not resent.
    const current = values.filter((value) => {
      const published = publishedRevisions.get(value.sessionID) ?? -1;
      return value.revision > published ||
        value.revision === published && !value.replay;
    });
    const entries = current.flatMap((value) =>
      value.metadata ? [value.metadata] : []
    );
    for (
      let offset = 0;
      offset < entries.length;
      offset += policy.publishrows
    ) {
      await send({
        t: "catalog",
        run: run!,
        id: 0,
        connection,
        entries: entries.slice(offset, offset + policy.publishrows),
        part: 0,
        last: true,
        authoritative: false,
      }, signal);
    }
    for (const value of current) {
      const turns = Object.entries(value.delta.turns.upsert),
        remove = value.delta.turns.remove;
      const count = Math.max(
        1,
        Math.ceil((turns.length + remove.length) / policy.publishrows),
      );
      for (let part = 0; part < count; part++) {
        const from = part * policy.publishrows, to = from + policy.publishrows;
        const delta: DigestDelta = {
          ...value.delta,
          summary: value.delta.summary,
          turns: {
            upsert: Object.fromEntries(turns.slice(from, to)),
            remove: remove.slice(
              Math.max(0, from - turns.length),
              Math.max(0, to - turns.length),
            ),
          },
        };
        await send({
          t: "digest",
          run: run!,
          id: 0,
          sessionID: value.sessionID,
          revision: value.revision,
          part,
          last: part === count - 1,
          delta,
        }, signal);
      }
      publishedRevisions.set(value.sessionID, value.revision);
    }
  });
}
/** A temporary scalar snapshot, captured in bounded reads before credit waits.
 * Interleaved writes invalidate capture, never splice two revisions together. */
async function publishStored(
  sessionID: string,
  cached = false,
  reserved?: DigestPublicationReservation,
  includeTurns = true,
): Promise<void> {
  const signal = execution.getStore()?.signal ?? lifetime.signal;
  const reservation = reserved ?? publicationOrder.reserve(
    sessionID,
    "background",
    true,
  );
  await reservation.run(signal, async () => {
    for (;;) {
      signal.throwIfAborted();
      const row = store!.summary([sessionID])[0];
      if (!row) return;
      const saved = snapshot(row), revision = saved.summary.revision;
      const progress = store!.helpers([sessionID])[0];
      const parts: FromWorker[] = [];
      let changed = false;
      if (!includeTurns) {
        parts.push({
          t: "digest",
          run: run!,
          id: 0,
          sessionID,
          revision,
          part: 0,
          last: true,
          delta: {
            helper: progress ? helper(progress) : null,
            summary: {
              ...saved.summary,
              ...(cached && !saved.deleted ? { refreshing: true } : {}),
            },
            turns: {
              upsert: {},
              remove: [],
            },
            deleted: saved.deleted,
          },
        });
      } else {
        let after = "", part = 0;
        for (;;) {
          const turns = store!.turns([sessionID], after, policy.publishrows);
          parts.push({
            t: "digest",
            run: run!,
            id: 0,
            sessionID,
            revision,
            part,
            last: turns.length < policy.publishrows,
            snapshot: true,
            delta: {
              helper: progress ? helper(progress) : null,
              summary: {
                ...saved.summary,
                ...(cached && !saved.deleted ? { refreshing: true } : {}),
              },
              turns: {
                upsert: Object.fromEntries(
                  turns.map((turn) => [turn.turn_id, usage(turn)]),
                ),
                remove: [],
              },
              deleted: saved.deleted,
            },
          });
          if (turns.length < policy.publishrows) break;
          after = digestTurnCursor(turns.at(-1)!);
          part++;
          await yieldChunk(signal);
          if (store!.summary([sessionID])[0]?.revision !== revision) {
            changed = true;
            break;
          }
        }
      }
      if (changed) continue;
      if (revision < (publishedRevisions.get(sessionID) ?? -1)) return;
      if (reserved) {
        for (const value of parts) await send(value, signal);
      } else {
        // Earlier committed packets may still be buffered after their ordering
        // reservation retires. Drain that prefix before sending replay directly.
        await batches!.settle(signal);
        // The batch drain is essential. Keep replay out of it so every credit
        // wait resumes under this reservation's optional/donated eligibility.
        for (const value of parts) await sendRaw(value, signal);
      }
      publishedRevisions.set(sessionID, revision);
      return;
    }
  });
}
/** Rebuildable digest replay parks between identities without a native permit. */
function replayStored(signal: AbortSignal, cached: boolean): Promise<void> {
  return scheduler!.execute(
    (signal, turn) =>
      execution.run({ signal, turn }, async () => {
        let after = "";
        for (;;) {
          const rows = store!.catalog(
            sink!.identity,
            after,
            policy.publishrows,
          );
          if (!rows.length) return;
          for (const row of rows) {
            await publishStored(row.id, cached);
            await yieldChunk(signal);
          }
          after = rows.at(-1)!.id;
        }
      }),
    signal,
    "background",
    false,
    false,
    true,
  );
}
function kick(): void {
  wakeGeneration++;
  wake?.();
  wake = undefined;
}
/** Catalog/dirty-inventory admission shares bounded reads and real task yields. */
async function admitCatalog(
  entries: readonly SessionMetadata[],
  signal: AbortSignal,
  options: { invalidate: boolean; helpers: boolean },
): Promise<void> {
  const admitted = connection;
  for (let offset = 0; offset < entries.length; offset += policy.batch) {
    signal.throwIfAborted();
    if (connection !== admitted) {
      throw new Error("Digest catalog generation was replaced");
    }
    const chunk = entries.slice(offset, offset + policy.batch);
    const saved = new Map(
      store!.summary(chunk.map((entry) => entry.id)).map((
        row,
      ) => [row.id, row]),
    );
    const pending: SessionMetadata[] = [];
    for (const entry of chunk) {
      observedDuringScan?.add(entry.id);
      const row = saved.get(entry.id);
      const isPending = row?.deleted_at === null && sink!.pending(entry.id);
      const tracked = catalogRowProgress(row, isPending);
      if (tracked) {
        progress?.row(
          entry.id,
          entry.directory,
          tracked.ready,
          tracked.messages,
        );
      }
      if (isPending) pending.push(entry);
    }
    if (options.invalidate) {
      db!.transaction(() => {
        for (const entry of pending) sink!.invalidate(entry.id, 0);
      });
    }
    for (const entry of pending) {
      admitPendingSession(
        scheduler!,
        {
          provider: sink!.identity,
          sessionID: entry.id,
          directory: entry.directory,
          updated: entry.timeUpdated,
        },
        "background",
        options.invalidate,
      );
    }
    for (const entry of chunk) {
      if (!entry.parentID || saved.get(entry.id)?.deleted_at) continue;
      if (options.helpers) sink!.invalidateHelper(entry.id);
      // A hint may finish before this identity is discovered. Catalog admission
      // owns resuming its persisted dirty intent, without restarting ready work.
      else if (!sink!.requestHelper(entry.id, false)) continue;
      admitPendingSession(
        scheduler!,
        {
          provider: sink!.identity,
          sessionID: entry.id,
          directory: entry.directory,
          updated: entry.timeUpdated,
          projection: "helper",
          interruptible: true,
        },
        "background",
        options.helpers,
      );
    }
    await yieldChunk(signal);
  }
}
async function idle(generation: number): Promise<void> {
  if (generation !== wakeGeneration || lifetime.signal.aborted) return;
  await new Promise<void>((resolve) => {
    wake = () => {
      resolve();
    };
  });
}
async function pump(): Promise<void> {
  while (!lifetime.signal.aborted) {
    const generation = wakeGeneration;
    try {
      if (await scheduler!.tick()) {
        // The turn is released. Let incoming worker messages enter the priority
        // queue before selecting the next ready continuation.
        await sleep(0, lifetime.signal);
        continue;
      }
      if (batches?.flush()) continue;
      if (diagnostics) {
        post({
          t: "pressure",
          run: run!,
          id: 0,
          queued: scheduler!.queued,
          active: scheduler!.executing,
          sliceMs: 0,
          nativeActive: nativeReadsGate.optionalActive,
          publicationWaiting: publicationCredit.waiting.size,
          heldCredits: Math.max(0, 1 - publicationCredit.available),
          nativeReads: { ...nativeReads },
        });
      }
      await idle(generation);
    } catch (error) {
      if (lifetime.signal.aborted) break;
      post({
        t: "error",
        run: run!,
        id: 0,
        scope: "worker",
        message: errorMessage(error),
      });
    }
  }
}
async function start(
  message: Extract<ToWorker, { t: "start" }>,
): Promise<void> {
  if (run) throw new Error("Digest worker already started");
  run = message.run;
  managedReader = !!message.managedReader;
  policy = message.policy;
  diagnostics = !!message.diagnostics;
  progress = new DigestProgress(`${message.run}:0`);
  // Initial discovery is finite. Summary refresh scans keep this generation's
  // known total instead of reopening its enumeration lifetime.
  progressTimer = setInterval(() => {
    post({
      t: "progress",
      run: run!,
      id: 0,
      values: progress!.values(
        nativeUnavailable
          ? "native unavailable"
          : publicationCredit.waiting.size
          ? "waiting for publication credit"
          : scheduler?.waitReason ??
            (nativePermitsWaiting
              ? nativePermitWait
              : nativeWaiting
              ? "waiting for native data"
              : undefined),
      ),
    });
  }, 1000);
  try {
    const selected = selectDigestProvider(message.provider, message.native);
    helperOnMessages = selected.helperOnMessages ?? false;
    readerMembers = new Set(message.readerMembers ?? selected.readerMembers);
    readCodecs = selected.reads;
    isolatedReads = selected.isolatedReads;
    const create = () =>
      selected.create(
        policy,
        {
          sql: providerDb!.connection,
          placements: db!.connection,
          transaction: function transactReader(callback) {
            return commitCoordinator!.transact(
              callback,
              function invalidateUncommitted(sessionID) {
                sink!.invalidate(sessionID, 0);
              },
            );
          },
          read: (id) => {
            const row = store!.summary([id])[0];
            const progress = store!.helpers([id])[0];
            return row &&
              {
                ...snapshot(row),
                ...(progress ? { helper: helper(progress) } : {}),
              };
          },
          turn: (id, turn) => {
            const row = store!.turn(id, turn);
            return row && usage(row);
          },
          *known() {
            let after = "";
            while (true) {
              const rows = store!.catalog(
                selected.key,
                after,
                policy.batch,
              );
              if (!rows.length) return;
              for (const row of rows) yield snapshot(row);
              after = rows.at(-1)!.id;
            }
          },
          write: (metadata, delta, checkpoint) => {
            observedDuringScan?.add(metadata.id);
            commitCoordinator?.recordWrite(metadata.id);
            return write(store!, selected.key, metadata, delta, checkpoint);
          },
          publish,
          publishAll,
          diagnostic: (sessionID, error) =>
            post({
              t: "error",
              run: run!,
              id: 0,
              scope: sessionID ? "session" : "worker",
              sessionID,
              message: errorMessage(error),
            }),
        },
        {
          wait,
          records: readerStorage!.storage,
          requestTranscript: requestTranscriptCoverage,
          listed: (entries, signal) =>
            admitCatalog(entries, signal, {
              invalidate: false,
              helpers: false,
            }),
          prefetchList: (input, read) =>
            scheduler!.prefetchList(input, (signal, turn) =>
              execution.run({ signal, turn }, () =>
                read(signal))),
          ioWait: nativeWait,
          retryable: sqliteBusy,
          admission: async (signal, lane) => {
            const context = execution.getStore();
            const priority = context?.turn.priority;
            const interactive = priority === "interactive";
            const release = await nativeReadsGate.acquire(
              signal,
              isEssentialTurn(priority),
              () =>
                scheduler!.interruptIO(signal),
              digestReadLane(lane, interactive, context?.catalog),
              context?.promotion,
              digestReadLane(lane, true, context?.catalog),
            );
            if (!signal.aborted) context?.admitted?.();
            return release;
          },
          work: (ms) => execution.getStore()?.turn.charge(ms),
        },
        message.diagnostics
          ? (operation, sample) => {
            nativeReads[operation] = (nativeReads[operation] ?? 0) + 1;
            const context = execution.getStore();
            if (context?.nativeReads) {
              context.nativeReads[operation] =
                (context.nativeReads[operation] ?? 0) + 1;
            }
            if (sample) context?.headerRows?.push(sample);
          }
          : undefined,
      );
    db = await sqliteRetry(
      () =>
        new DigestDb(
          message.statePath,
          [digestMigrations],
          digestWorkerDbOptions({
            busyms: 0,
            diagnostic: (text) =>
              diagnosticsLog("info")(
                "info",
                message.instance === undefined
                  ? text
                  : `digest (${message.instance}): ${text}`,
              ),
          }),
        ),
      lifetime.signal,
      policy,
      wait,
    );
    providerDb = await sqliteRetry(
      () =>
        openProviderArea(message.statePath, selected.key, selected.migrations),
      lifetime.signal,
      policy,
      wait,
    );
    store = new DigestStore(db);
    commitCoordinator = new ReaderCommitCoordinator(
      db,
      providerDb,
      selected.key,
    );
    // A prior owner reported failed storage. Opening an existing database is a
    // read, so do not publish healthy until this replacement commits a probe.
    if (message.storageRecovery) {
      db.probe();
      providerDb.probe();
    }
    stopStorage = processStorage.listen((state) =>
      post({ t: "storage", run: run!, id: 0, state })
    );
    post({ t: "storage", run: run!, id: 0, state: processStorage.status() });
    readerStorage = await sqliteRetry(
      () =>
        openInstanceStorage(message.statePath, selected.key, {
          busy: policy,
          wait,
        }),
      lifetime.signal,
      policy,
      wait,
    );
    ({ sink, legacyReaders } = create());
    connection = message.connection ?? 0;
    sink.connection(connection);
    commitCoordinator.reconcile(function reconcileUncommitted(sessionID) {
      sink!.invalidate(sessionID, 0);
    });
    const selectedSink = sink;
    const dataDir = providerAreaPath(message.statePath, selected.key);
    let discovered: SessionMetadata[] = [];
    let readerDeliveries: ReaderDeliveries = {};
    let completeInventory: ReadonlySet<string> | undefined;
    let inventoryCut: Map<string, number> | undefined;
    const reconcileRetained = !!selectedSink.readerInventory &&
      store.catalog(selected.key, "", 1).length > 0;
    let scanCursor: string | undefined;
    let initialScan = !!message.managedReader &&
      !!selectedSink.readerInitialScan;
    let terminalsComplete = false;
    let discoveryScan = false;
    let readerWake = 0, readerDrained = 0;
    let initialRetryAttempt = 0;
    const maxInitialRetries = 3;
    contractReader = new ReaderExecution(
      resolveReader([{
        name: selected.key,
        createReader: selected.createReader(
          selectedSink,
          reconcileRetained,
          initialScan,
          () => readerInventoryLifetime !== undefined,
        ),
      }], message.provider),
      message.native,
      {
        generation: message.generation ?? 1,
        dataDir,
        storage: readerStorage.storage,
        log: ({ text }) => diagnosticsLog("info")("info", text),
        report(input) {
          const facts = input.sessions ?? [];
          discovered = facts.map(sessionFactToMetadata);
          if (readerInventoryLifetime) {
            readerDeliveries = readerDeliveryPatch(facts);
            for (const row of discovered) {
              if (row.activity) delete row.activity.delivered;
            }
          }
          if (
            input.complete?.authority === "current" &&
            input.complete.scope &&
            typeof input.complete.scope === "object" &&
            "kind" in input.complete.scope &&
            input.complete.scope.kind === "terminals"
          ) {
            terminalsComplete = true;
          }
          completeInventory = currentInstanceInventory(input.complete);
        },
        sourceChanged() {
          post({ t: "reader.changed", run: run!, id: 0 });
        },
      },
    );
    const captureInventoryCut = async function captureInventoryCut(
      signal: AbortSignal,
    ): Promise<Map<string, number>> {
      const cut = new Map<string, number>();
      let after = "";
      for (;;) {
        const rows = store!.catalog(selected.key, after, policy.batch);
        if (!rows.length) return cut;
        for (const row of rows) {
          if (row.deleted_at === null) cut.set(row.id, row.revision);
        }
        after = rows.at(-1)!.id;
        await yieldChunk(signal);
      }
    };
    const commitCompleteInventory = async function commitCompleteInventory(
      present: ReadonlySet<string>,
      cut: Map<string, number>,
      observed: ReadonlySet<string> | undefined,
      signal: AbortSignal,
    ): Promise<void> {
      const ids = [...cut.keys()];
      for (let offset = 0; offset < ids.length; offset += policy.batch) {
        signal.throwIfAborted();
        const missing = missingReaderSessions(
          present,
          cut,
          store!.summary(ids.slice(offset, offset + policy.batch)),
          observed,
        );
        if (missing.length) {
          store!.markDeleted(missing, Date.now(), "provider");
          for (const id of missing) await publishStored(id);
        }
        await yieldChunk(signal);
      }
    };
    scheduler = new DigestScheduler(policy, {
      // Reclaimable page cache is capacity, not pressure. Deno's `available`
      // estimates admission without swapping; `free` counts unused pages only.
      freeMemory: () => Deno.systemMemoryInfo().available,
      sleep,
      wake: kick,
      discover: (signal, turn) =>
        execution.run({ signal, turn }, async () => {
          if (initialScan || readerInventoryLifetime) return false;
          discoveryScan = true;
          try {
            progress?.enumerate();
            discovered = [];
            completeInventory = undefined;
            if (reconcileRetained && scanCursor === undefined) {
              observedDuringScan = new Set();
              inventoryCut = await captureInventoryCut(signal);
            }
            const { cursor, done: complete } = await contractReader!.scan(
              { cursor: scanCursor, budget: { items: policy.batch } },
              signal,
              turn,
            );
            scanCursor = cursor;
            if (completeInventory && inventoryCut) {
              await commitCompleteInventory(
                completeInventory,
                inventoryCut,
                observedDuringScan,
                signal,
              );
              inventoryCut = undefined;
              observedDuringScan = undefined;
            }
            const entries = discovered;
            await admitCatalog(entries, signal, {
              invalidate: false,
              helpers: true,
            });
            if (complete) progress?.complete();
            if (!entries.length && !complete) {
              await wait(sleep(policy.retryms, signal));
            }
            return !complete;
          } finally {
            discoveryScan = false;
            drainReaderInventory();
          }
        }),
    });
    scheduler.viewers(false);
    const drainReaderInventory = function drainReaderInventory() {
      if (
        !message.managedReader || !readerReady || discoveryScan ||
        readerInventoryLifetime ||
        (!initialScan && readerWake === readerDrained)
      ) return;
      const owner = readerInventoryLifetime = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, owner.signal]);
      const admitted = connection;
      const wake = readerWake;
      const startup = initialScan;
      clearReaderInitialRetry();
      let failed = false;
      let scanDone = false;
      void scheduler!.execute(
        (signal, turn) =>
          execution.run({ signal, turn }, async () => {
            for (;;) {
              signal.throwIfAborted();
              if (connection !== admitted) return;
              discovered = [];
              readerDeliveries = {};
              const page = await contractReader!.scan(
                {
                  cursor: scanCursor,
                  budget: { items: Math.min(policy.batch, policy.publishrows) },
                },
                signal,
                turn,
              );
              scanCursor = page.cursor;
              signal.throwIfAborted();
              if (connection !== admitted) return;
              const deleted = new Set(
                store!.summary(discovered.map(({ id }) => id))
                  .filter((row) => row.deleted_at !== null).map(({ id }) => id),
              );
              const entries = discovered.filter(({ id }) => !deleted.has(id));
              for (let at = 0; at < entries.length; at += policy.publishrows) {
                if (connection !== admitted) return;
                const chunk = entries.slice(at, at + policy.publishrows);
                await send({
                  t: "catalog",
                  run: run!,
                  id: 0,
                  connection: admitted,
                  entries: chunk,
                  part: 0,
                  last: true,
                  authoritative: false,
                  terminalInventory: true,
                  readerDeliveries: Object.fromEntries(chunk.flatMap(({ id }) =>
                    readerDeliveries[id] ? [[id, readerDeliveries[id]]] : []
                  )),
                }, signal);
              }
              if (!entries.length && !page.done) {
                await yieldChunk(signal);
              }
              if (page.done) {
                scanDone = true;
                return;
              }
            }
          }),
        signal,
        "attention",
      ).catch(function initialScanFailed(error) {
        failed = true;
        if (!signal.aborted) {
          post({
            t: "error",
            run: run!,
            id: 0,
            scope: "worker",
            message: errorMessage(error),
          });
        }
      }).finally(function managedScanSettled() {
        if (readerInventoryLifetime === owner) {
          readerInventoryLifetime = undefined;
        }
        const settlement = decideManagedInitialScanSettlement({
          aborted: signal.aborted,
          lifetimeAborted: lifetime.signal.aborted,
          readerReady,
          failed,
          startup,
          done: scanDone,
          terminalsComplete,
          retryAttempt: initialRetryAttempt,
          maxRetries: maxInitialRetries,
          retryMs: policy.retryms,
          wakeAdvanced: readerWake !== wake,
        });
        if (!signal.aborted && !failed && !startup) readerDrained = wake;
        if (settlement.kind === "complete") {
          initialScan = false;
          progress?.complete();
          initialRetryAttempt = 0;
          post({
            t: "reader.initial.complete",
            run: run!,
            id: 0,
            connection: admitted,
          });
          if (readerWake !== wake) drainReaderInventory();
          scheduler?.discoveryChanged();
        } else if (settlement.kind === "retry") {
          initialRetryAttempt++;
          clearReaderInitialRetry();
          readerInitialRetryTimer = setTimeout(
            function retryManagedInitialScan() {
              readerInitialRetryTimer = undefined;
              if (
                readerReady && !lifetime.signal.aborted &&
                connection === admitted
              ) {
                drainReaderInventory();
              }
            },
            settlement.delayMs,
          );
        } else if (settlement.kind === "drain") {
          drainReaderInventory();
          if (!signal.aborted && !failed) scheduler?.discoveryChanged();
        } else if (!signal.aborted && !failed) {
          scheduler?.discoveryChanged();
        }
      });
    };
    startReaderInventory = function wakeReaderInventory(readyEdge = false) {
      if (readyEdge && !initialScan) {
        post({ t: "reader.initial.complete", run: run!, id: 0, connection });
      }
      if (selectedSink.readerDeliveryScan) readerWake++;
      drainReaderInventory();
    };
    storageTimer = setInterval(() => {
      if (
        !processStorage.status().degraded || lifetime.signal.aborted ||
        storageProbePending
      ) return;
      storageProbePending = true;
      void scheduler!.execute(
        () => Promise.resolve(processStorage.probe()),
        lifetime.signal,
        "interactive",
      ).catch((error) => {
        if (!isCancellation(error)) console.error("Storage recovery", error);
      }).finally(() => {
        storageProbePending = false;
      });
    }, policy.retryms);
    batches = new DigestBatch({
      rows: policy.publishrows,
      signal: lifetime.signal,
      wait,
      schedule: (write) =>
        scheduler!.execute(
          (signal, turn) => execution.run({ signal, turn }, write),
          lifetime.signal,
          execution.getStore()?.turn.priority ?? "background",
          false,
          true,
        ),
      send: (values) => sendRaw({ t: "digests", run: run!, id: 0, values }),
    });
    scheduler.register({
      identity: sink.identity,
      catalog: (signal) => selectedSink.catalog(signal),
      detail: readTurnUsage,
      close: () =>
        contractReader!.close({ signal: new AbortController().signal }),
      step: (job, budget, signal, turn) =>
        execution.run(
          { signal, turn, nativeReads: {}, headerRows: [] },
          () =>
            sqliteRetry(
              async () => {
                const admittedConnection = connection;
                try {
                  // Accepted deletion retires queued work as well as source
                  // metadata. A tombstone cannot require native I/O or retry.
                  if (store!.summary([job.sessionID])[0]?.deleted_at) return;
                  if (
                    inventoryRevision > inventoryComplete ||
                    !store!.summary([job.sessionID]).length
                  ) {
                    const admitted = inventoryRevision;
                    const entries = await sink!.hydrate(
                      [job.sessionID],
                      signal,
                    );
                    if (connection !== admittedConnection) return "reconcile";
                    await admitCatalog(entries, signal, {
                      invalidate: false,
                      helpers: false,
                    });
                    if (connection !== admittedConnection) return "reconcile";
                    inventoryComplete = Math.max(inventoryComplete, admitted);
                  }
                  const start = performance.now();
                  const work = turn.workms;
                  const cursor = await sink!.step(job, budget, signal, turn);
                  if (connection !== admittedConnection) return "reconcile";
                  nativeUnavailable = (job.projection === "helper"
                    ? store!.helpers([job.sessionID])[0]?.state
                    : store!.summary([job.sessionID])[0]?.state) ===
                    "unavailable";
                  if (!cursor && nativeUnavailable) {
                    await wait(sleep(policy.retryms, signal));
                    return "reconcile";
                  }
                  progress?.chunk(job.directory, turn.workms - work);
                  if (message.diagnostics) {
                    post({
                      t: "pressure",
                      run: run!,
                      id: 0,
                      queued: scheduler!.queued,
                      active: 1,
                      sliceMs: performance.now() - start,
                      nativeReads: { ...nativeReads },
                      sliceReads: { ...execution.getStore()!.nativeReads },
                      headerRows: execution.getStore()!.headerRows,
                    });
                  }
                  return cursor;
                } catch (error) {
                  signal.throwIfAborted();
                  if (connection !== admittedConnection) return "reconcile";
                  if (sqliteBusy(error)) throw error;
                  const row = store!.summary([job.sessionID])[0];
                  // Deletion may commit while this job is waiting for native I/O.
                  if (row?.deleted_at) return;
                  nativeUnavailable = true;
                  if (row) {
                    const saved = snapshot(row);
                    const helperRow = job.projection === "helper"
                      ? store!.helpers([job.sessionID])[0]
                      : undefined;
                    const retainedHelper = helperRow && helper(helperRow);
                    const delta: DigestDelta = {
                      summary: {
                        ...saved.summary,
                        state: "unavailable",
                        stale: true,
                        refreshing: false,
                        error: errorMessage(error),
                        revision: saved.summary.revision + 1,
                      },
                      ...(job.projection === "helper"
                        ? {
                          helper: {
                            state: "unavailable" as const,
                            revision: (retainedHelper?.revision ?? 0) + 1,
                            progress: retainedHelper?.progress ??
                              { state: "unavailable" as const },
                          },
                        }
                        : {}),
                      turns: { upsert: {}, remove: [] },
                      deleted: saved.deleted,
                    };
                    db!.transaction(() =>
                      write(
                        store!,
                        selectedSink.identity,
                        saved.metadata,
                        delta,
                      )
                    );
                    await publish({
                      sessionID: job.sessionID,
                      revision: delta.summary.revision,
                      delta,
                    });
                  }
                  post({
                    t: "error",
                    run: run!,
                    id: 0,
                    scope: "session",
                    sessionID: job.sessionID,
                    message: errorMessage(error),
                  });
                  await wait(sleep(policy.retryms, signal));
                  return "reconcile";
                }
              },
              signal,
              policy,
              wait,
            ),
        ),
    });
    requests = new DigestRequests(run, scheduler);
    loop = pump();
    // Retained sessions are hydrated by key, never replayed as a startup catalog.
    post({ t: "accepted", run, id: message.id });
  } catch (error) {
    clearInterval(storageTimer);
    stopStorage?.();
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(function stopScheduler() {
        return scheduler?.stop();
      }),
      Promise.resolve().then(function closeReader() {
        return contractReader
          ? contractReader.close({ signal: new AbortController().signal })
          : sink?.close();
      }),
    ]);
    const errors = [
      error,
      ...cleanup.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      ),
    ];
    try {
      await closeDatabases();
    } catch (failure) {
      errors.push(failure);
    } finally {
      sink = undefined;
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Digest startup and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}
/** All independent database owners release before shutdown can be acknowledged. */
async function closeDatabases(): Promise<void> {
  const owners = [readerStorage, providerDb, db];
  readerStorage = undefined;
  providerDb = undefined;
  db = undefined;
  const results = await Promise.allSettled(
    owners.map((owner) => owner?.close()),
  );
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []
  );
  if (errors.length) {
    throw new AggregateError(errors, "Digest database cleanup failed");
  }
}
async function stop(message: ToWorker): Promise<void> {
  clearReaderInitialRetry();
  clearInterval(storageTimer);
  stopStorage?.();
  clearInterval(progressTimer);
  lifetime.abort();
  activeScopedSessions.clear();
  pendingScopedSessions.clear();
  for (const id of servingReads.keys()) releaseServing(id);
  kick();
  replenishCredit(publicationCredit, 0);
  replenishCredit(replyCredit, 0);
  const closing = scheduler?.stop();
  await starting?.catch(() => {});
  await closing;
  await requests?.stop();
  await batches?.close();
  await loop;
  let closeError: unknown;
  try {
    await closeDatabases();
  } catch (error) {
    closeError = error;
  }
  post({
    t: "stopped",
    run: message.run,
    id: message.id,
    ...(closeError !== undefined ? { error: errorMessage(closeError) } : {}),
  });
  globalThis.close();
}
function handle(message: ToWorker): void {
  if (message.t === "start") {
    starting = start(message);
    void starting.catch((error) => {
      if (!lifetime.signal.aborted) {
        post({
          t: "error",
          run: message.run,
          id: message.id,
          scope: "worker",
          message: errorMessage(error),
        });
      }
    });
    return;
  }
  if (message.run !== run) return;
  if (message.t === "stop") {
    void stop(message).catch((error) =>
      post({
        t: "error",
        run: run!,
        id: message.id,
        scope: "worker",
        message: errorMessage(error),
      })
    );
    return;
  }
  if (!requests || !scheduler || !sink) return;
  if (message.t === "reader.ready") {
    readerReady = true;
    startReaderInventory?.(true);
    const scoped = collectActiveScopedSessions(activeScopedSessions);
    if (scoped.length) {
      for (const id of scoped) pendingScopedSessions.add(id);
      drainScopedPending();
      kick();
    }
    return;
  }
  if (
    message.t === "reader.disconnected" || message.t === "reader.connecting"
  ) {
    readerReady = false;
    pendingScopedSessions.clear();
    clearReaderInitialRetry();
    readerInventoryLifetime?.abort();
    if (message.t === "reader.connecting" && message.connection > connection) {
      connection = message.connection;
      sink.connection(connection);
    }
    return;
  }
  if (message.t === "reader.storage.changed") {
    startReaderInventory?.();
    return;
  }
  if (message.t === "projects.evidence") {
    const task = requests.run(run!, message.id, async (signal, turn) => {
      const evidence = await turn.join(
        reconcileProjectEvidence(message.input, signal),
      );
      signal.throwIfAborted();
      post({ t: "projects.evidence", run: run!, id: message.id, evidence });
    }, "background");
    observeTask(task, message);
    kick();
    return;
  }
  if (message.t === "discovery.project") {
    sink.discoveryProject(message.directory, message.active);
    scheduler.discoveryChanged();
    return;
  }
  if (message.t === "native.acquire") {
    const controller = new AbortController(),
      value = { controller } as {
        controller: AbortController;
        release?: () => void;
      };
    servingReads.set(message.id, value);
    void nativeReadsGate.acquire(
      controller.signal,
      message.lane !== "background",
      undefined,
      message.lane,
    ).then((release) => {
      if (controller.signal.aborted) {
        release();
        return;
      }
      value.release = release;
      post({ t: "native.granted", run: run!, id: message.id });
    }, () => {});
    return;
  }
  if (message.t === "native.release") {
    releaseServing(message.request);
    return;
  }
  if (message.t === "read.promote") {
    requests.promote(message.run, message.id);
    return;
  }
  if (message.t === "cancel" || message.t === "read.cancel") {
    if (message.t === "cancel") releaseServing(message.request);
    requests.cancel(
      message.run,
      message.t === "cancel" ? message.request : message.id,
    );
    kick();
    return;
  }
  if (message.t === "credit" || message.t === "read.credit") {
    if (message.workms) scheduler.charge(message.workms);
    if (message.t === "read.credit") replenishCredit(replyCredit, 1);
    else replenishCredit(publicationCredit, message.publications);
    return;
  }
  if (message.t === "scope") {
    if (message.released) {
      activeScopedSessions.delete(message.owner);
      scheduler.release(message.owner);
    } else {
      if (message.sessions.length) {
        activeScopedSessions.set(message.owner, [...message.sessions]);
      } else {
        activeScopedSessions.delete(message.owner);
      }
      scheduler.setScope(message.owner, message);
      if (
        message.sessions.length &&
        canAdmitScopedWork(managedReader, readerReady)
      ) {
        for (const id of message.sessions) pendingScopedSessions.add(id);
        drainScopedPending();
      }
    }
    kick();
    return;
  }
  if (message.t === "interactive") {
    scheduler.interactive(message.owner, message.active);
    kick();
    return;
  }
  if (message.t === "requested") {
    scheduler.requested(message.elapsed);
    return;
  }
  if (message.t === "transcript.coverage") {
    const task = requests.run(
      run!,
      message.id,
      (signal, turn) =>
        execution.run({ signal, turn }, () =>
          sqliteRetry(
            async () => {
              signal.throwIfAborted();
              if (message.connection === connection) {
                if (message.boundary) {
                  await sink!.coverTranscript?.(
                    message.sessionID,
                    message.boundary,
                    signal,
                  );
                  signal.throwIfAborted();
                  if (message.connection !== connection) return;
                }
                requestTranscriptCoverage(
                  message.sessionID,
                  message.priority,
                );
              }
            },
            signal,
            policy,
            wait,
          )),
      message.priority,
      true, // interruptible
      true, // optional
    );
    observeTask(task, message);
    kick();
    return;
  }
  if (message.t === "dirty") {
    const task = requests.run(
      run!,
      message.id,
      (signal, turn) =>
        execution.run({ signal, turn }, () =>
          sqliteRetry(
            () => {
              signal.throwIfAborted();
              if (message.connection !== connection) {
                post({ t: "accepted", run: run!, id: message.id });
                return;
              }
              db!.transaction(() => {
                for (const dirty of message.sessions) {
                  observedDuringScan?.add(dirty.sessionID);
                  if (dirty.reason === "delivery") continue;
                  let row = store!.summary([dirty.sessionID])[0];
                  if (!row && dirty.metadata?.id === dirty.sessionID) {
                    write(store!, sink!.identity, dirty.metadata, {
                      summary: { state: "digesting", revision: 0 },
                      turns: { upsert: {}, remove: [] },
                      deleted: null,
                    });
                    row = store!.summary([dirty.sessionID])[0];
                  }
                  const helper = helperObservation(
                    helperOnMessages,
                    dirty.reason,
                    row,
                  );
                  if (helper) {
                    if (
                      sink!.requestHelper(
                        dirty.sessionID,
                        helper === "changed",
                      )
                    ) {
                      const identity = {
                        provider: sink!.identity,
                        sessionID: dirty.sessionID,
                        directory: row?.directory ?? dirty.metadata?.directory,
                        updated: resolveDirtyUpdated(row, dirty),
                        projection: "helper" as const,
                        interruptible: true,
                      };
                      admitPendingSession(
                        scheduler!,
                        identity,
                        "visible",
                        helper === "changed",
                        helper === "changed" ? dirty : undefined,
                      );
                    }
                  }
                  if (
                    dirty.reason === "helper" || dirty.reason === "helper-hint"
                  ) {
                    if (!row) inventoryRevision++;
                    continue;
                  }
                  if (dirty.reason === "attention") {
                    const identity = {
                      provider: sink!.identity,
                      sessionID: dirty.sessionID,
                      directory: row?.directory ?? dirty.metadata?.directory,
                      updated: resolveDirtyUpdated(row, dirty),
                    };
                    if (
                      !scheduler!.promote(identity, "attention") &&
                      shouldAdmitScopedSession(
                        row,
                        () =>
                          canAdmitScopedWork(managedReader, readerReady) &&
                          sink!.pending(dirty.sessionID),
                      )
                    ) scheduler!.enqueue(identity, "attention");
                    continue;
                  }
                  if (
                    !row || dirty.reason === "presence" ||
                    dirty.reason === "metadata"
                  ) {
                    inventoryRevision++;
                  }
                  sink!.invalidate(
                    dirty.sessionID,
                    dirty.revision,
                    dirty.messages,
                  );
                  admitPendingSession(
                    scheduler!,
                    {
                      provider: sink!.identity,
                      sessionID: dirty.sessionID,
                      directory: row?.directory ?? dirty.metadata?.directory,
                      updated: resolveDirtyUpdated(row, dirty),
                    },
                    "background",
                    true,
                    dirty,
                  );
                }
              });
              const delivery = message.sessions.filter((dirty) =>
                dirty.reason === "delivery"
              );
              if (delivery.length && sink!.observeDelivery) {
                for (const dirty of delivery) sink!.observeDelivery(dirty);
                startReaderInventory?.();
              }
              post({ t: "accepted", run: run!, id: message.id });
            },
            signal,
            policy,
            wait,
          )),
    );
    observeTask(task, message);
    kick();
    return;
  }
  let publishing = false;
  let admitted = false;
  function signalReadAdmission() {
    if (admitted || message.t !== "read" || !message.reportAdmission) return;
    admitted = true;
    post({ t: "read.admitted", run: run!, id: message.id });
  }
  const task = requests.run(
    run!,
    message.id,
    (signal, turn, promotion) =>
      execution.run(
        {
          signal,
          turn,
          promotion,
          publishing: () => publishing = true,
          catalog: message.t === "read" && message.catalog,
          admitted: signalReadAdmission,
        },
        () =>
          sqliteRetry(
            async () => {
              if (message.t === "hydrate") {
                const publishKeys = async (
                  entries: readonly SessionMetadata[],
                ) => {
                  for (
                    let offset = 0;
                    offset < message.sessions.length;
                    offset += policy.publishrows
                  ) {
                    const keys = message.sessions.slice(
                      offset,
                      offset + policy.publishrows,
                    );
                    const retained = store!.summary(keys).map(snapshot);
                    await send({
                      t: "catalog",
                      run: run!,
                      id: 0,
                      connection,
                      entries: keys.flatMap((id) =>
                        entries.find((entry) => entry.id === id) ??
                          retained.find((row) => row.metadata.id === id)
                            ?.metadata ??
                          []
                      ),
                      part: 0,
                      last: true,
                      authoritative: false,
                    }, signal);
                    for (const value of retained) {
                      await publishStored(
                        value.metadata.id,
                        false,
                        publicationOrder.reserve(
                          value.metadata.id,
                          turn.priority,
                        ),
                        message.turns !== false,
                      );
                    }
                  }
                };
                // A keyed last-good baseline is independent of native readiness.
                await publishKeys([]);
                if (!message.retained) {
                  let entries: SessionMetadata[];
                  try {
                    entries = await sink!.hydrate(message.sessions, signal);
                  } catch (error) {
                    signal.throwIfAborted();
                    const failure = hostedFailure(error);
                    if (
                      !(failure instanceof OperationFailure) ||
                      failure.outcome !== "unavailable" ||
                      store!.summary(message.sessions).length !==
                        message.sessions.length
                    ) throw error;
                    nativeUnavailable = true;
                    await batches!.settle(signal);
                    post({ t: "accepted", run: run!, id: message.id });
                    return;
                  }
                  await publishKeys(entries);
                  await admitCatalog(entries, signal, {
                    invalidate: false,
                    helpers: true,
                  });
                }
                await batches!.settle(signal);
                post({ t: "accepted", run: run!, id: message.id });
              } else if (message.t === "projects") {
                if (message.connection < connection) {
                  throw new Error("Stale native connection");
                }
                connection = message.connection;
                sink!.connection(connection);
                let part = 0;
                const value = await sink!.projects(signal, async (projects) => {
                  for (
                    let offset = 0;
                    offset < projects.length;
                    offset += policy.publishrows
                  ) {
                    await send({
                      t: "projects",
                      run: run!,
                      id: message.id,
                      projects: projects.slice(
                        offset,
                        offset + policy.publishrows,
                      ),
                      part: part++,
                      last: false,
                    }, signal);
                  }
                }, message.directory);
                await send({
                  t: "projects",
                  run: run!,
                  id: message.id,
                  projects: [],
                  hints: value.hints,
                  part,
                  last: true,
                }, signal);
              } else if (message.t === "catalog") {
                if (message.connection < connection) {
                  throw new Error("Stale native connection");
                }
                if (cachedReplay) {
                  const cached = cachedReplay;
                  cachedReplay = undefined;
                  cached.controller.abort(
                    new DOMException(
                      "Fresh catalog supersedes cached publication",
                      "AbortError",
                    ),
                  );
                  await wait(cached.task.catch((error) => {
                    if (
                      !isCancellation(error)
                    ) throw error;
                  }));
                }
                connection = message.connection;
                progress = new DigestProgress(
                  `${run}:${connection}:${message.id}`,
                );
                sink!.connection(connection);
                const current = () => {
                  signal.throwIfAborted();
                  if (connection !== message.connection) {
                    throw new Error("Digest catalog generation was replaced");
                  }
                };
                const context = execution.getStore()!;
                const changed = context.catalogPublications = new Map<
                  string,
                  DigestPublicationReservation
                >();
                try {
                  let result: Awaited<
                    ReturnType<WorkerDigestSink["catalog"]>
                  >;
                  try {
                    result = await sink!.catalog(signal);
                  } finally {
                    context.catalogPublications = undefined;
                  }
                  const entries = [];
                  const discovered = new Set(
                    result.entries.map(({ id }) => id),
                  );
                  let catalogAfter = "";
                  while (true) {
                    current();
                    const rows = store!.catalog(
                      sink!.identity,
                      catalogAfter,
                      policy.batch,
                    );
                    if (!rows.length) break;
                    for (const row of rows) {
                      // Live discoveries get their enqueue decision in admitCatalog.
                      if (discovered.has(row.id)) continue;
                      const tracked = catalogRowProgress(row, false);
                      if (tracked) {
                        progress?.row(
                          row.id,
                          row.directory,
                          tracked.ready,
                          tracked.messages,
                        );
                      }
                    }
                    entries.push(...rows.map((row) => snapshot(row).metadata));
                    // This catalog supersedes cached replay, including unchanged
                    // tombstones whose digest chunks may not have arrived yet.
                    for (const row of rows) {
                      if (!changed.has(row.id)) {
                        changed.set(row.id, publicationOrder.reserve(row.id));
                      }
                    }
                    catalogAfter = rows.at(-1)!.id;
                    await yieldChunk(signal);
                  }
                  for (
                    let offset = 0, part = 0;
                    offset < entries.length || part === 0;
                    offset += policy.publishrows, part++
                  ) {
                    current();
                    await send({
                      t: "catalog",
                      run: run!,
                      id: message.id,
                      connection,
                      entries: entries.slice(
                        offset,
                        offset + policy.publishrows,
                      ),
                      part,
                      last: offset + policy.publishrows >= entries.length,
                      authoritative: result.authoritative,
                      ...(offset === 0 ? { hints: result.hints } : {}),
                    }, signal);
                  }
                  current();
                  await admitCatalog(result.entries, signal, {
                    invalidate: true,
                    helpers: true,
                  });
                  progress?.complete();
                  scheduler!.discoveryComplete();
                  const controller = new AbortController();
                  const task = replayStored(
                    AbortSignal.any([controller.signal, lifetime.signal]),
                    false,
                  );
                  cachedReplay = { controller, task };
                  observeTask(task, message);
                } finally {
                  for (const reserved of changed.values()) reserved.release();
                }
              } else if (message.t === "retained.list") {
                signal.throwIfAborted();
                const items = store!.retainedPage(sink!.identity, message.input)
                  .map((row) => snapshot(row).metadata);
                post({ t: "retained.list", run: run!, id: message.id, items });
              } else if (message.t === "read") {
                // The selected contribution owns its reader/codec; dispatch has no kind switch.
                try {
                  await publishRead(message, signal);
                } catch (error) {
                  signal.throwIfAborted();
                  const failure = hostedFailure(error);
                  post({
                    t: "read.failure",
                    run: run!,
                    id: message.id,
                    outcome: failure instanceof OperationFailure &&
                        failure.outcome === "rejected"
                      ? "rejected"
                      : "unavailable",
                    failure: preserveFailure(failure, {
                      code: failure instanceof OperationFailure &&
                          failure.outcome !== "unknown"
                        ? failure.code
                        : "native.unavailable",
                      retry: failure instanceof OperationFailure &&
                          failure.outcome === "rejected"
                        ? "new-intent"
                        : "same-intent",
                      diagnosticID: crypto.randomUUID(),
                    }),
                  });
                  if (!isCancellation(error)) {
                    post({
                      t: "error",
                      run: run!,
                      id: 0,
                      scope: "worker",
                      message: `Provider read: ${errorMessage(error)}`,
                    });
                  }
                }
              } else if (message.t === "deleted") {
                if (message.connection === connection) {
                  for (const item of message.sessions) {
                    await sink!.deleted(
                      connection,
                      item.sessionID,
                      item.revision,
                      item.metadata,
                    );
                  }
                  if (sink!.readerDeliveryScan) startReaderInventory?.();
                  await batches!.settle(signal);
                }
                post({ t: "accepted", run: run!, id: message.id });
              } else if (message.t === "transcript") {
                const metadata = await sink!.transcriptMetadata(
                  message.sessionID,
                  message.turns,
                  signal,
                  message.cutoff,
                  undefined,
                  message.foreground,
                );
                post({
                  t: "transcript",
                  run: run!,
                  id: message.id,
                  sessionID: message.sessionID,
                  metadata,
                });
              } else if (message.t === "detail") {
                const detail = await readTurnUsage(
                  message.sessionID,
                  message.turnID,
                  signal,
                );
                const count = Math.max(
                  1,
                  Math.ceil(
                    detail.calls.length / policy.publishrows,
                  ),
                );
                for (let part = 0; part < count; part++) {
                  await send({
                    t: "detail",
                    run: run!,
                    id: message.id,
                    sessionID: message.sessionID,
                    part,
                    last: part === count - 1,
                    turnID: detail.turnID,
                    revision: detail.revision,
                    ...(part === 0
                      ? {
                        summary: detail.summary,
                        aggregation: detail.aggregation,
                      }
                      : {}),
                    calls: detail.calls.slice(
                      part * policy.publishrows,
                      (part + 1) * policy.publishrows,
                    ),
                  }, signal);
                }
              } else if (message.t === "deleteIntent") {
                await sink!.deleteIntent(
                  message.sessionID,
                  message.intent,
                  message.phase,
                  message.connection,
                );
                post({ t: "accepted", run: run!, id: message.id });
              }
            },
            signal,
            policy,
            wait,
          ),
      ),
    digestRequestPriority(message),
    message.t === "read",
    // A read with its own native capacity does not borrow an idle batch slot.
    message.t === "read" && message.optional === true &&
      !isolatedReads?.has(message.kind),
    () => publishing,
    message.t === "read" && message.promotable === true,
  );
  observeTask(task, message);
  kick();
}
function observeTask(task: Promise<unknown>, message: ToWorker): void {
  void task.catch((error) => {
    if (!isCancellation(error)) {
      post({
        t: "error",
        run: run!,
        id: message.id,
        scope: "worker",
        message: errorMessage(error),
      });
    }
  });
}
globalThis.onmessage = ({ data }: MessageEvent<ToWorker>) => handle(data);
