// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { StorageWrite } from "@otk/contract";

/** Bounds every retained request record, settled or not. */
export const MAX_RETAINED_REQUESTS = 5000;
/** Records read or removed by one lifecycle step. */
export const LIFECYCLE_BATCH = 100;
/** One pointer per record, oldest first. The stored name predates schema 2,
 * when only settled records had one. */
export const agePrefix = "requests/settled/";

export interface AgePointer {
  created: number;
  sessionID: string;
  id: string;
}

/** Progress of the schema 2 migration; persisted with the rows it covers. */
export type LifecycleBackfill =
  | { phase: "pointers"; after?: string }
  | { phase: "count"; after?: string; counted: number };

/** Without usable progress the walk restarts; it skips what is already done. */
export function parseBackfill(saved: string | undefined): LifecycleBackfill {
  const start: LifecycleBackfill = { phase: "pointers" };
  if (saved === undefined) return start;
  let value: Partial<Extract<LifecycleBackfill, { phase: "count" }>> | {
    phase?: "pointers";
    after?: string;
  } | null;
  try {
    value = parseJson(saved);
  } catch {
    return start;
  }
  const after = typeof value?.after === "string"
    ? { after: value.after }
    : undefined;
  if (value?.phase === "count" && Number.isSafeInteger(value.counted)) {
    return { phase: "count", ...after, counted: value.counted! };
  }
  return value?.phase === "pointers" ? { ...start, ...after } : start;
}

const ascending = (value: number) =>
  String(Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value))))
    .padStart(16, "0");

export function ageKey({ created, sessionID, id }: AgePointer): string {
  return `${agePrefix}${ascending(created)}/${encodeURIComponent(sessionID)}/${
    encodeURIComponent(id)
  }`;
}

/** The `<session>/<id>` tail shared by record and pointer keys. */
export function parseRecordTail(
  tail: string,
): Omit<AgePointer, "created"> | undefined {
  const [sessionID, id, ...rest] = tail.split("/");
  if (!sessionID || id === undefined || rest.length) return;
  try {
    return {
      sessionID: decodeURIComponent(sessionID),
      id: decodeURIComponent(id),
    };
  } catch {
    return;
  }
}

export function parseAgeKey(key: string): AgePointer | undefined {
  const at = key.indexOf("/", agePrefix.length);
  const record = at < 0 ? undefined : parseRecordTail(key.slice(at + 1));
  return record &&
    { created: Number(key.slice(agePrefix.length, at)), ...record };
}

/** An unsettled record written before schema 2 has no recorded time and is the
 * first to go. */
export function recordAge(
  record: {
    observed?: number;
    outcome?: { time: { created: number } };
  },
): number {
  const created = record.outcome?.time.created ?? record.observed;
  return Number.isFinite(created) ? created! : 0;
}

/** Pointers added minus pointers removed, optionally only up to one key. */
export function pointerDelta(
  writes: readonly StorageWrite[],
  through?: string,
): number {
  let delta = 0;
  for (const { kind, key } of writes) {
    if (
      !key.startsWith(agePrefix) || (through !== undefined && key > through)
    ) continue;
    delta += kind === "put" ? 1 : -1;
  }
  return delta;
}

/** A write behind the recount's cursor changes what was already counted. */
export function recountAfter(
  backfill: LifecycleBackfill | undefined,
  writes: readonly StorageWrite[],
): LifecycleBackfill | undefined {
  if (backfill?.phase !== "count" || backfill.after === undefined) {
    return backfill;
  }
  const delta = pointerDelta(writes, backfill.after);
  return delta ? { ...backfill, counted: backfill.counted + delta } : backfill;
}

/** Steps leave the thread to other work; a failing store is retried slowly. */
export function maintenanceDelay(failures: number): number {
  return Math.min(60_000, 100 * 2 ** Math.min(failures, 10));
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** One run at a time. A request made during a run gets another one after it, so
 * work that appears behind the run is not left lying. */
export function maintenanceLoop(
  run: () => Promise<void>,
  signal: AbortSignal,
): () => Promise<void> {
  let due = false;
  let running: Promise<void> | undefined;
  async function loop() {
    try {
      while (due && !signal.aborted) {
        due = false;
        await run();
      }
    } finally {
      running = undefined;
    }
  }
  return function request() {
    due = true;
    return running ??= loop();
  };
}

/** Run one bounded step per idle tick until a step reports nothing left. */
export async function runRequestMaintenance(
  step: () => Promise<boolean>,
  signal: AbortSignal,
  diagnostic: (error: unknown) => void,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = pause,
): Promise<void> {
  let failures = 0;
  for (;;) {
    await wait(maintenanceDelay(failures), signal);
    if (signal.aborted) return;
    try {
      if (!await step()) return;
      failures = 0;
    } catch (error) {
      if (!failures++) diagnostic(error);
    }
  }
}
