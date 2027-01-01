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

type Entry = {
  directory: string;
  demand: AbortController;
  watch: CatalogFileWatch;
  common?: string;
  base?: string;
  request: ProjectEvidenceRequest;
  state: ProjectEvidenceState;
};

export type ProjectEvidenceState = "pending" | "known" | "unavailable";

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
        const changed =
          JSON.stringify(current.request) !== JSON.stringify(request);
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
      if (JSON.stringify(current.request) !== JSON.stringify(request)) {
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
    const settled = new Map<Entry, Exclude<ProjectEvidenceState, "pending">>();
    for (const entry of this.#pending) {
      this.#pending.delete(entry);
      settled.delete(entry);
      const signal = entry.demand.signal;
      try {
        const request = entry.request;
        const facts = await this.read(request, signal);
        if (signal.aborted || this.#pending.has(entry)) continue;
        if (!facts) {
          settled.set(entry, "unavailable");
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
            await this.identity.reconcileEvidence(
              facts,
              () =>
                !signal.aborted && !this.#pending.has(entry) && !this.#closed,
            );
            this.#queue(entry);
            continue;
          }
        }
        await this.identity.reconcileEvidence(
          facts,
          () => !signal.aborted && !this.#pending.has(entry) && !this.#closed,
        );
        settled.set(entry, settledEvidence(facts));
      } catch (cause) {
        if (!signal.aborted) {
          this.diagnostic(cause);
          settled.set(entry, "unavailable");
        }
      }
    }
    // A checkout's remote can join another checkout in this same roster pass.
    // Rows publish as each read arrives; saved policy waits for the roster proof.
    for (const [entry, state] of settled) {
      if (!entry.demand.signal.aborted) entry.state = state;
    }
    if (!this.#closed && settled.size) this.settled();
  }

  async close(): Promise<void> {
    this.roster([]);
    this.#closed = true;
    await this.#job;
    await Promise.all(this.#watchTasks);
  }
}
