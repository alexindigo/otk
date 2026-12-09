// SPDX-License-Identifier: LGPL-3.0-only
import type {
  SessionMetadataPage,
  SessionMetadataPageRequest,
  SessionMetadataScope,
} from "@otk/harness";
import { type HydrationScope, MAX_SESSION_LIST_SIZE } from "@otk/protocol";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";
import type { OwnershipMap } from "../index/ownership.ts";
import type { IndexStore } from "../index/store.ts";
import type { BackgroundReadSchedule } from "../ws/registry.ts";
import {
  hydrationGroupKey,
  type HydrationRebuildSchedule,
} from "./inbox-hydration.ts";

export type NativeHydrationScope = Extract<
  HydrationScope,
  { kind: "recentSessions" | "taskSessions" }
>;
type Selector = Exclude<SessionMetadataScope, { kind: "all" }>;

export interface HydrationCoverageSource {
  id: string;
  generation: string;
  signal: AbortSignal;
  current(): boolean;
  read(
    input: SessionMetadataPageRequest,
    signal: AbortSignal,
  ): Promise<SessionMetadataPage>;
  cut(): {
    publish(
      page: SessionMetadataPage,
      selector: Selector,
      current: () => boolean,
    ): string[] | Promise<string[]>;
    close(): void;
  };
}

export interface HydrationCoverageSources {
  directory(instance: string): HydrationCoverageSource | undefined;
  session(id: string): HydrationCoverageSource | undefined;
  close(): void;
}

/** Unsettled contributors may not yet have any checkout aliases in Inbox. */
export function activeProjectInventorySettled(
  instances: InstanceRegistry,
): boolean {
  for (const owner of instances.values()) {
    if (owner.initialInventoryComplete || !owner.publication().active()) {
      continue;
    }
    if (owner.container) {
      // Recorded profiles are marked starting before their runtimes attach.
      const { status } = owner.container;
      if (
        status === "starting" || status === "restarting" || status === "running"
      ) {
        return false;
      }
    } else if (owner === instances.default || owner.status !== "idle") {
      return false;
    }
  }
  return true;
}

export type HydrationCoverageQuery = {
  source: HydrationCoverageSource;
  selector: Selector;
  cursor?: string;
};
type Query = HydrationCoverageQuery;
export type HydrationCoveragePlan = {
  stamp: string;
  queries: readonly Query[];
};

export function coveragePlan(
  stamp: string | number,
  queries: readonly Query[],
): HydrationCoveragePlan {
  return {
    stamp: JSON.stringify([
      stamp,
      queries.map(({ source, selector }) => [
        source.id,
        source.generation,
        selector,
      ]),
    ]),
    queries,
  };
}

interface Attempt {
  scope: NativeHydrationScope;
  stamp: string;
  queries: Set<Query>;
  visited: Set<string>;
  lifetime: AbortController;
  proven: boolean;
}

/** A coverage proof is not a catalog. Keep selectors, continuations and IDs only. */
export class InboxHydrationCoverage {
  readonly #ownerID = crypto.randomUUID();
  #page = 0;
  #attempts = new Map<string, Attempt>();
  #ready = new Set<Attempt>();
  #working = false;
  #scheduled?: () => void;
  #closed = false;

  constructor(
    private readonly plan: (
      scope: NativeHydrationScope,
    ) => HydrationCoveragePlan | undefined,
    private readonly schedule: HydrationRebuildSchedule,
    private readonly pageRows: number,
    private readonly scheduleBackground: BackgroundReadSchedule,
  ) {}

  /** Only a fresh demand may start or retry. Pin its proof through reply assembly. */
  demand(scope: NativeHydrationScope): () => boolean {
    const key = hydrationGroupKey(scope);
    this.#reconcile(key);
    let attempt = this.#attempts.get(key);
    if (attempt?.proven) {
      const proof = attempt;
      return () => {
        this.#reconcile(key);
        return this.#attempts.get(key) === proof;
      };
    }
    if (!attempt && !this.#closed) {
      const plan = this.plan(scope);
      if (plan) {
        attempt = {
          scope,
          stamp: plan.stamp,
          queries: new Set(plan.queries.map((query) => ({ ...query }))),
          visited: new Set(),
          lifetime: new AbortController(),
          proven: false,
        };
        for (const { source, selector } of plan.queries) {
          if (selector.kind === "children") {
            this.#visit(attempt, source, selector.parentID);
          }
        }
        this.#attempts.set(key, attempt);
        this.#ready.add(attempt);
        this.#schedule();
      }
    }
    return () => false;
  }

  invalidate(scope: NativeHydrationScope): void {
    const attempt = this.#attempts.get(hydrationGroupKey(scope));
    if (attempt) this.#retire(attempt);
  }

  reconcile(): void {
    for (const key of this.#attempts.keys()) this.#reconcile(key);
  }

  reset(): void {
    for (const attempt of this.#attempts.values()) this.#retire(attempt);
  }

  close(): void {
    this.#closed = true;
    this.reset();
  }

  #reconcile(key: string): void {
    const attempt = this.#attempts.get(key);
    if (attempt && this.plan(attempt.scope)?.stamp !== attempt.stamp) {
      this.#retire(attempt);
    }
  }

  #current(attempt: Attempt): boolean {
    const key = hydrationGroupKey(attempt.scope);
    this.#reconcile(key);
    return this.#attempts.get(key) === attempt;
  }

  #retire(attempt: Attempt): void {
    const key = hydrationGroupKey(attempt.scope);
    if (this.#attempts.get(key) !== attempt) return;
    this.#attempts.delete(key);
    this.#ready.delete(attempt);
    attempt.queries.clear();
    attempt.visited.clear();
    attempt.lifetime.abort();
    if (!this.#ready.size) {
      this.#scheduled?.();
      this.#scheduled = undefined;
    }
  }

  #visit(
    attempt: Attempt,
    source: HydrationCoverageSource,
    id: string,
  ): boolean {
    const key = JSON.stringify([source.id, id]);
    if (attempt.visited.has(key)) return false;
    attempt.visited.add(key);
    return true;
  }

  #schedule(): void {
    if (this.#closed || this.#working || this.#scheduled || !this.#ready.size) {
      return;
    }
    this.#scheduled = this.schedule(() => {
      this.#scheduled = undefined;
      const attempt = this.#ready.values().next().value;
      if (!attempt) return;
      this.#ready.delete(attempt);
      this.#working = true;
      void this.#step(attempt).catch(() => this.#retire(attempt)).finally(
        () => {
          this.#working = false;
          this.#schedule();
        },
      );
    });
  }

  #publicationTurn<T>(
    signal: AbortSignal,
    publish: () => T | Promise<T>,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort);
        stop();
        reject(signal.reason);
      };
      const stop = this.schedule(() => {
        signal.removeEventListener("abort", abort);
        try {
          resolve(publish());
        } catch (error) {
          reject(error);
        }
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async #step(attempt: Attempt): Promise<void> {
    if (!this.#current(attempt)) return;
    const query = attempt.queries.values().next().value;
    if (!query) {
      attempt.proven = true;
      attempt.visited.clear();
      return;
    }
    const { source, selector, cursor } = query;
    const signal = AbortSignal.any([source.signal, attempt.lifetime.signal]);
    const current = () =>
      !signal.aborted && source.current() && this.#current(attempt);
    if (!current()) return this.#retire(attempt);
    let cut: ReturnType<HydrationCoverageSource["cut"]> | undefined;
    try {
      const page = await this.scheduleBackground(
        { id: this.#ownerID, signal },
        "inbox.hydration.coverage",
        // Each page owns a new cut, even on retry of the same native cursor.
        String(++this.#page),
        (admitted) => {
          if (!current()) return Promise.resolve(undefined);
          cut = source.cut();
          return source.read({
            scope: selector,
            limit: Math.min(this.pageRows, MAX_SESSION_LIST_SIZE),
            ...(cursor !== undefined ? { cursor } : {}),
          }, admitted);
        },
      );
      const publication = cut;
      if (!page || !publication || !current()) return this.#retire(attempt);
      const next = page.cursor;
      if (
        page.coverage === "proven"
          ? next !== undefined
          : !next || next === cursor
      ) return this.#retire(attempt);
      // The adapter read (and its permission) has settled. Publish in a new
      // serving turn. A writer-backed publication releases that turn while
      // joining ownership, rank, and index installation.
      const ids = await this.#publicationTurn(
        signal,
        () =>
          current()
            ? publication.publish(
              page,
              selector,
              () => !signal.aborted && source.current(),
            )
            : [],
      );
      if (!current()) return this.#retire(attempt);
      if (selector.kind === "children") {
        for (const id of ids) {
          if (this.#visit(attempt, source, id)) {
            attempt.queries.add({
              source,
              selector: { kind: "children", parentID: id },
            });
          }
        }
      }
      if (next !== undefined) query.cursor = next;
      else attempt.queries.delete(query);
      if (attempt.queries.size) this.#ready.add(attempt);
      else {
        attempt.proven = true;
        attempt.visited.clear();
      }
    } finally {
      cut?.close();
    }
  }
}

/** Lend IndexStore's existing instance admission and publication path. */
export function hydrationCoverageSources(
  index: IndexStore,
  ownership: OwnershipMap,
  directory: (id: string) => InstanceRuntime | undefined,
  session: (id: string) => InstanceRuntime | undefined,
): HydrationCoverageSources {
  // Only a page overtaken by a live write is stale. A new cut may positively
  // prove an evicted row; actual tombstones stay with the canonical index.
  let changed: Set<string> | undefined;
  const stopRemoval = index.observeRemoval((id) => changed?.add(id));
  const stopChange = index.observe((entry, before, delta) => {
    if (!delta || entry.deleted || before?.deleted) changed?.add(entry.id);
  });
  function source(
    instance: InstanceRuntime | undefined,
  ): HydrationCoverageSource | undefined {
    const core = instance?.harness.core;
    if (!instance || !core?.listSessionMetadata || !instance.nativeReady) {
      return;
    }
    const publication = instance.publication();
    const generation = instance.providerGeneration;
    const current = () =>
      publication.active() && instance.nativeReady &&
      instance.providerGeneration === generation;
    const admission = ownership.scope(publication);
    return {
      id: publication.instanceID,
      generation,
      signal: instance.publicationSignal,
      current,
      read: (input, signal) => core.listSessionMetadata!(input, signal),
      cut() {
        const observed = changed = new Set<string>();
        return {
          close() {
            if (changed === observed) changed = undefined;
          },
          publish({ rows }, selector, valid) {
            const matches = (
              row: Pick<
                SessionMetadataPage["rows"][number],
                "directory" | "id" | "parentID"
              >,
            ) => {
              switch (selector.kind) {
                case "directory":
                  return row.directory === selector.directory;
                case "session":
                  return row.id === selector.sessionID;
                case "children":
                  return row.parentID === selector.parentID;
              }
            };
            const view = index.scoped(admission, (row) => {
              if (!valid() || observed.has(row.id)) return false;
              const previous = index.snapshotEntry(row.id);
              return !previous ||
                !previous.deleted && row.timeUpdated > previous.timeUpdated;
            });
            const matching = rows.filter(matches);
            const merge: NonNullable<
              Parameters<typeof view.upsertCatalog>[1]
            > = (row, previous) => {
              if (!previous) return row;
              // Scalar inventory owns no activity facts, regardless of its clock.
              const { activity, activityAuthority, attention, retry, status } =
                previous;
              return {
                ...row,
                activity,
                activityAuthority,
                attention,
                retry,
                status,
                taskCreateMarker: row.taskCreateMarker ??
                  previous.taskCreateMarker,
              };
            };
            const admitted = () =>
              matching.flatMap(({ id }) => {
                const live = index.snapshotEntry(id);
                return live && admission.owns(id) && matches(live) ? [id] : [];
              });
            if (view.publishAcknowledgedCatalog) {
              return view.publishAcknowledgedCatalog(matching, merge, valid)
                .then(admitted);
            }
            view.publicationPacket(() => view.upsertCatalog(matching, merge));
            return admitted();
          },
        };
      },
    };
  }
  return {
    directory: (id) => source(directory(id)),
    session: (id) => source(session(id)),
    close() {
      stopChange();
      stopRemoval();
      changed = undefined;
    },
  };
}
