// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import {
  CatalogFileWatch,
  type ProjectEvidence,
  type ProjectEvidenceRequest,
} from "@otk/harness";
import type { ProjectIdentity } from "./project-identity.ts";

export type ReadProjectEvidence = (
  request: ProjectEvidenceRequest,
  signal: AbortSignal,
) => Promise<ProjectEvidence | undefined>;

export const EVIDENCE_BATCH_SIZE = 64;
export const EVIDENCE_BATCH_WINDOW_MS = 16;

type Entry = {
  directory: string;
  demand: AbortController;
  watch: CatalogFileWatch;
  common?: string;
  base?: string;
  request: ProjectEvidenceRequest;
  state: ProjectEvidenceState;
  epoch: number;
};

export type ProjectEvidenceState = "pending" | "known" | "unavailable";

export function sameEvidenceRequest(
  a: ProjectEvidenceRequest,
  b: ProjectEvidenceRequest,
): boolean {
  if (a.directory !== b.directory || a.canonical !== b.canonical) return false;
  const ac = a.candidates ?? [];
  const bc = b.candidates ?? [];
  if (ac.length !== bc.length) return false;
  for (let i = 0; i < ac.length; i++) {
    if (ac[i] !== bc[i]) return false;
  }
  return true;
}

export function shouldFlushEvidenceBatch(
  count: number,
  elapsedMs: number,
  hasOverlap: boolean,
): boolean {
  return count > 0 &&
    (hasOverlap || count >= EVIDENCE_BATCH_SIZE ||
      elapsedMs >= EVIDENCE_BATCH_WINDOW_MS);
}

export function settledEvidence(
  facts: ProjectEvidence | undefined,
): Exclude<ProjectEvidenceState, "pending"> {
  const repository = facts?.repository;
  return repository === null ||
      (repository?.present && repository.remote !== undefined)
    ? "known"
    : "unavailable";
}

/** True only when the roster membership changed, not on pure rank/order ticks. */
export function rosterDirectoriesChanged(
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>,
): boolean {
  if (previous.size !== next.size) return true;
  for (const directory of next) {
    if (!previous.has(directory)) return true;
  }
  return false;
}

/** Exact Git inputs, not every file under the project or its worktree store. */
export function projectWatchEvent(
  directory: string,
  watched: string,
  entry: string,
): boolean {
  if (entry === watched) return true;
  if (watched === directory) return entry === join(directory, ".git");
  if (watched === dirname(directory)) return entry === directory;
  return entry === join(watched, "config");
}

/** One demand owner. A bounded scheduler job reads one queued directory at a time. */
export class ProjectEvidenceReconciler {
  #entries = new Map<string, Entry>();
  #roster = new Set<string>();
  #pending = new Set<Entry>();
  #watchTasks = new Set<Promise<void>>();
  #job?: Promise<void>;
  #closed = false;
  #logged = false;
  constructor(
    readonly identity: Pick<ProjectIdentity, "evidenceRequest"> & {
      reconcileEvidence(
        facts: ProjectEvidence,
        current?: () => boolean,
      ):
        | ReturnType<ProjectIdentity["reconcileEvidence"]>
        | Promise<ReturnType<ProjectIdentity["reconcileEvidence"]>>;
      reconcileEvidenceBatch?(
        batch: readonly ProjectEvidence[],
        current?: () => boolean,
      ):
        | ReturnType<ProjectIdentity["reconcileEvidence"]>
        | undefined
        | Promise<ReturnType<ProjectIdentity["reconcileEvidence"]> | undefined>;
    },
    readonly read: ReadProjectEvidence,
    readonly diagnostic: (cause: unknown) => void,
    readonly settled: () => void = () => {},
  ) {}

  state(directory: string): ProjectEvidenceState {
    // A previously unadmitted row cannot authorize a durable change either.
    return this.#entries.get(directory)?.state ?? "unavailable";
  }

  roster(directories: readonly string[], retryDegradedWatch = true): void {
    if (this.#closed) return;
    const keep = new Set(directories);
    const setChanged = rosterDirectoriesChanged(this.#roster, keep);
    this.#roster = keep;
    for (const [directory, entry] of this.#entries) {
      if (keep.has(directory)) continue;
      this.#entries.delete(directory);
      this.#pending.delete(entry);
      entry.demand.abort();
      entry.watch.close();
    }
    for (const directory of keep) {
      const request = this.identity.evidenceRequest(directory, this.#roster);
      const current = this.#entries.get(directory);
      if (current) {
        const changed = !sameEvidenceRequest(current.request, request);
        current.request = request;
        if (
          changed ||
          (retryDegradedWatch && setChanged && current.watch.degraded &&
            current.state !== "pending")
        ) {
          this.#queue(current);
        }
      } else {
        const entry: Entry = {
          directory,
          request,
          state: "pending",
          epoch: 0,
          demand: new AbortController(),
          watch: new CatalogFileWatch(
            directory,
            () => this.#queue(entry),
            (work) => {
              this.#watchTasks.add(work);
              void work.then(() => this.#watchTasks.delete(work));
            },
            (cause) => this.#watchUnavailable(cause),
            undefined,
            (path, watched) => projectWatchEvent(directory, watched, path),
            () => true,
          ),
        };
        this.#entries.set(directory, entry);
        this.#queue(entry);
      }
    }
  }

  /** Re-evaluate requests only for already-admitted directories whose
   * identity hints changed, avoiding a full-roster scan on every commit. */
  recheck(directories: ReadonlySet<string>): void {
    if (this.#closed) return;
    for (const directory of directories) {
      const current = this.#entries.get(directory);
      if (!current) continue;
      const request = this.identity.evidenceRequest(directory, this.#roster);
      if (!sameEvidenceRequest(current.request, request)) {
        current.request = request;
        this.#queue(current);
      }
    }
  }

  #watchUnavailable(cause: unknown): void {
    if (this.#logged) return;
    this.#logged = true;
    this.diagnostic(
      new Error("Project Git watch unavailable; re-read on roster changes", {
        cause,
      }),
    );
  }

  #queue(entry: Entry): void {
    if (entry.demand.signal.aborted) return;
    entry.epoch++;
    entry.state = "pending";
    this.#pending.add(entry);
    this.#start();
  }

  #queuePass2(entry: Entry): void {
    if (entry.demand.signal.aborted) return;
    entry.state = "pending";
    this.#pending.add(entry);
    this.#start();
  }

  #start(): void {
    if (this.#job || !this.#pending.size) return;
    // Coalesce synchronous roster changes before sending the first worker job.
    this.#job = Promise.resolve().then(() => this.#drain()).finally(() => {
      this.#job = undefined;
      this.#start();
    });
  }

  async #drain(): Promise<void> {
    const settled = new Map<
      Entry,
      { state: Exclude<ProjectEvidenceState, "pending">; epoch: number }
    >();
    type BufferedItem = { entry: Entry; facts: ProjectEvidence; epoch: number };
    const batch: BufferedItem[] = [];
    const batchedEntries = new Set<Entry>();
    let batchStartedAt = 0;

    const isFresh = (item: BufferedItem) =>
      !item.entry.demand.signal.aborted &&
      item.entry.epoch === item.epoch &&
      !this.#closed;

    const markUnavailable = (items: readonly BufferedItem[]) => {
      for (const item of items) {
        if (
          !item.entry.demand.signal.aborted &&
          !this.#pending.has(item.entry) &&
          item.entry.epoch === item.epoch
        ) {
          settled.set(item.entry, {
            state: "unavailable",
            epoch: item.epoch,
          });
        }
      }
    };

    const flushBatch = async (): Promise<void> => {
      if (!batch.length) return;
      const items = batch.splice(0);
      batchedEntries.clear();
      batchStartedAt = 0;
      if (this.identity.reconcileEvidenceBatch) {
        try {
          while (!this.#closed) {
            const fresh = items.filter(isFresh);
            if (!fresh.length) break;
            const snap = fresh.map((item) => item.facts);
            const snapCurrent = () => !this.#closed && fresh.every(isFresh);
            const applied = await this.identity.reconcileEvidenceBatch(
              snap,
              snapCurrent,
            );
            if (applied !== undefined) break;
            if (snapCurrent()) {
              markUnavailable(fresh);
              break;
            }
          }
        } catch (cause) {
          if (!this.#closed) this.diagnostic(cause);
          markUnavailable(items);
        }
      } else {
        for (const item of items) {
          if (!isFresh(item)) continue;
          try {
            await this.identity.reconcileEvidence(
              item.facts,
              () => isFresh(item),
            );
          } catch (cause) {
            if (!this.#closed) this.diagnostic(cause);
            markUnavailable([item]);
          }
        }
      }
    };

    while (this.#pending.size && !this.#closed) {
      for (const entry of this.#pending) {
        // Flush buffered facts for this entry before starting its next read
        // (e.g. pass-2 after pass-1 watch arming) so pass-1 commits promptly
        // and cannot deadlock on a gated pass-2 read.
        if (
          shouldFlushEvidenceBatch(batch.length, 0, batchedEntries.has(entry))
        ) {
          await flushBatch();
          if (
            this.#closed || entry.demand.signal.aborted ||
            !this.#pending.has(entry)
          ) {
            continue;
          }
        }
        this.#pending.delete(entry);
        settled.delete(entry);
        const signal = entry.demand.signal;
        const epoch = entry.epoch;
        try {
          const request = entry.request;
          const facts = await this.read(request, signal);
          if (signal.aborted || entry.epoch !== epoch || this.#closed) continue;
          if (!facts) {
            settled.set(entry, { state: "unavailable", epoch });
            continue;
          }
          // Arm the watcher before settling the sample. When targets change, one
          // re-read covers the interval between reading Git and arming the watch.
          const base = facts.directoryPresent === false
            ? dirname(entry.directory)
            : entry.directory;
          if (entry.base !== base || entry.common !== facts.common) {
            const paths = facts.common ? [base, facts.common] : [base];
            entry.base = base;
            entry.common = facts.common;
            entry.watch.prune(paths);
            for (const path of paths) entry.watch.add(path);
            if (!entry.watch.degraded) {
              if (!batch.length) batchStartedAt = performance.now();
              batch.push({ entry, facts, epoch });
              batchedEntries.add(entry);
              this.#queuePass2(entry);
              if (
                shouldFlushEvidenceBatch(
                  batch.length,
                  performance.now() - batchStartedAt,
                  false,
                )
              ) {
                await flushBatch();
              }
              continue;
            }
          }
          if (!batch.length) batchStartedAt = performance.now();
          batch.push({ entry, facts, epoch });
          batchedEntries.add(entry);
          settled.set(entry, { state: settledEvidence(facts), epoch });
          if (
            shouldFlushEvidenceBatch(
              batch.length,
              performance.now() - batchStartedAt,
              false,
            )
          ) {
            await flushBatch();
          }
        } catch (cause) {
          if (!signal.aborted) {
            this.diagnostic(cause);
            settled.set(entry, { state: "unavailable", epoch });
          }
        }
      }
      await flushBatch();
    }

    // A checkout's remote can join another checkout in this same roster pass.
    // Rows publish as each read arrives; saved policy waits for the roster proof.
    let transitioned = 0;
    for (const [entry, { state, epoch }] of settled) {
      if (
        !entry.demand.signal.aborted &&
        !this.#pending.has(entry) &&
        entry.epoch === epoch
      ) {
        entry.state = state;
        transitioned++;
      }
    }
    if (!this.#closed && transitioned > 0) this.settled();
  }

  async close(): Promise<void> {
    this.roster([]);
    this.#closed = true;
    await this.#job;
    await Promise.all(this.#watchTasks);
  }
}
