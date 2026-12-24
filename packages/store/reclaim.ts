// SPDX-License-Identifier: LGPL-3.0-only
/** Gives space freed by deletes back to the filesystem in small steps. */
import type { DatabaseSync } from "node:sqlite";
import { sqliteBusy } from "./availability.ts";

/** Pages released by one step, which the serving thread runs. A page at the end
 * of the file that is already free costs a search of the whole freelist: about
 * 3 ms each with a million free pages. */
export const RECLAIM_PAGES = 8;
/** Free pages left for the next inserts, so small deletes move nothing. */
export const RECLAIM_RESERVE_PAGES = 1024;
/** Steps leave the thread to other work. */
export const RECLAIM_INTERVAL_MS = 100;
export const RECLAIM_MAX_DELAY_MS = 60_000;
const INCREMENTAL = 2;

export interface ReclaimConfig {
  readonly pages: number;
  readonly reservePages: number;
  readonly intervalMs: number;
}

export function resolveReclaimConfig(
  config?: Partial<ReclaimConfig>,
): ReclaimConfig {
  const pages = config?.pages ?? RECLAIM_PAGES;
  const reservePages = config?.reservePages ?? RECLAIM_RESERVE_PAGES;
  const intervalMs = config?.intervalMs ?? RECLAIM_INTERVAL_MS;
  if (!Number.isSafeInteger(pages) || pages < 1) {
    throw new TypeError("Invalid reclaim pages");
  }
  if (!Number.isSafeInteger(reservePages) || reservePages < 0) {
    throw new TypeError("Invalid reclaim reserve");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new TypeError("Invalid reclaim interval");
  }
  return { pages, reservePages, intervalMs };
}

function pragma(db: DatabaseSync, name: string): number {
  return Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
}

/** SQLite fixes the format with the first page it writes, so only an empty file
 * can take it here. An existing one needs the offline compaction. */
export function selectIncrementalVacuum(db: DatabaseSync): void {
  if (pragma(db, "page_count") === 0) {
    db.exec("PRAGMA auto_vacuum=INCREMENTAL");
  }
}

export function reclaimable(db: DatabaseSync): boolean {
  return pragma(db, "auto_vacuum") === INCREMENTAL;
}

/** Release at most `pages` pages. Returns false, without writing, once no more
 * than the reserve is free. */
export function reclaimStep(
  db: DatabaseSync,
  { pages, reservePages }: Omit<ReclaimConfig, "intervalMs">,
): boolean {
  const spare = pragma(db, "freelist_count") - reservePages;
  if (spare <= 0) return false;
  // The serving thread runs this. Another writer's lock is retried later.
  const busyms = pragma(db, "busy_timeout");
  db.exec("PRAGMA busy_timeout=0");
  try {
    // One row per page: exec() would stop after the first.
    db.prepare(`PRAGMA incremental_vacuum(${Math.min(pages, spare)})`)
      .all();
  } finally {
    db.exec(`PRAGMA busy_timeout=${busyms}`);
  }
  return true;
}

export function reclaimDelay(intervalMs: number, failures: number): number {
  return Math.min(
    RECLAIM_MAX_DELAY_MS,
    intervalMs * 2 ** Math.min(failures, 16),
  );
}

export interface SpaceReclaimerOptions {
  readonly config: ReclaimConfig;
  /** False while the storage is known to fail; the next commit starts again. */
  available(): boolean;
  /** A step committed. */
  reclaimed(): void;
  failed(error: unknown): void;
  /** Runs the step later and returns its cancellation. */
  schedule?(step: () => void, delayMs: number): () => void;
}

/** Pending reclamation never keeps the process alive. */
function scheduleStep(step: () => void, delayMs: number): () => void {
  const timer = setTimeout(step, delayMs);
  Deno.unrefTimer(timer);
  return () => clearTimeout(timer);
}

/** At most one step at a time. Commits start it, a short freelist ends it. */
export class SpaceReclaimer {
  #cancel?: () => void;
  #failures = 0;
  #reported = false;
  #closed = false;

  constructor(
    readonly db: DatabaseSync,
    readonly options: SpaceReclaimerOptions,
  ) {}

  notifyCommit(): void {
    if (this.#closed || this.#cancel) return;
    this.#cancel = (this.options.schedule ?? scheduleStep)(
      () => this.#step(),
      reclaimDelay(this.options.config.intervalMs, this.#failures),
    );
  }

  #step(): void {
    this.#cancel = undefined;
    if (!this.options.available()) return;
    let more = true;
    try {
      // A transaction left open across turns belongs to somebody else.
      if (!this.db.isTransaction) {
        more = reclaimStep(this.db, this.options.config);
        if (more) this.options.reclaimed();
      }
      this.#failures = 0;
      this.#reported = false;
    } catch (error) {
      this.#failures++;
      if (!sqliteBusy(error) && !this.#reported) {
        this.#reported = true;
        this.options.failed(error);
      }
    }
    if (more) this.notifyCommit();
  }

  close(): void {
    this.#closed = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }
}
