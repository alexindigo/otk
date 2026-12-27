// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetProvider, TargetRecord } from "@otk/target-contract";
import type { TargetsFeature } from "./targets.ts";

/** One deduplicated `listManaged` scan group covering one or more pools. */
export interface PoolScanGroup {
  readonly representative: TargetRecord;
  readonly provider: TargetProvider;
  readonly poolIDs: readonly string[];
}

/** Group pools sharing the same provider-declared `listManagedScopeKey` so a
 *  single reaper sweep scans each shared hypervisor scope once. */
export function groupPoolsByScanScope(
  pools: readonly TargetRecord[],
  resolveProvider: (kind: string) => TargetProvider | undefined,
): PoolScanGroup[] {
  const groups: {
    representative: TargetRecord;
    provider: TargetProvider;
    poolIDs: string[];
  }[] = [];
  const byScope = new Map<string, (typeof groups)[number]>();

  for (const pool of pools) {
    const provider = resolveProvider(pool.provider);
    if (!provider?.pool?.listManaged) continue;
    let scopeKey: string | undefined;
    try {
      scopeKey = provider.pool.listManagedScopeKey?.(pool);
    } catch {
      scopeKey = undefined;
    }
    if (scopeKey) {
      const fullKey = `${provider.kind}\0${scopeKey}`;
      const existing = byScope.get(fullKey);
      if (existing) {
        existing.poolIDs.push(pool.id);
        continue;
      }
      const created = {
        representative: pool,
        provider,
        poolIDs: [pool.id],
      };
      byScope.set(fullKey, created);
      groups.push(created);
      continue;
    }
    groups.push({ representative: pool, provider, poolIDs: [pool.id] });
  }

  return groups;
}

/** Default periodic sweep interval for expired/failed/orphaned forks (60 seconds). */
export const DEFAULT_REAPER_INTERVAL_MS = 60_000;
/** Default grace period before a `creating` fork is treated as stuck on periodic ticks (10 minutes). */
export const DEFAULT_STUCK_CREATING_GRACE_MS = 10 * 60_000;

export interface TargetReaperOptions {
  readonly intervalMs?: number;
  readonly stuckCreatingGraceMs?: number;
  readonly clock?: () => number;
  readonly onError?: (context: string, error: unknown) => void;
}

export interface TargetReaperReport {
  readonly expiredDestroyed: number;
  readonly failedDestroyed: number;
  readonly stuckDestroyed: number;
  readonly orphansDestroyed: number;
  readonly destroyingRecovered: number;
  readonly errors: number;
}

function defaultOnError(context: string, error: unknown): void {
  console.error(`target-reaper ${context}:`, error);
}

/** Startup orphan reconciler and periodic TTL/failure reaper for compute target pool forks. */
export class TargetReaper {
  readonly #intervalMs: number;
  readonly #stuckCreatingGraceMs: number;
  readonly #clock: () => number;
  readonly #onError: (context: string, error: unknown) => void;
  readonly #shutdown = new AbortController();
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<TargetReaperReport> | undefined;
  #stopped = false;

  constructor(
    readonly feature: TargetsFeature,
    options: TargetReaperOptions = {},
  ) {
    this.#intervalMs = options.intervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    this.#stuckCreatingGraceMs = options.stuckCreatingGraceMs ??
      DEFAULT_STUCK_CREATING_GRACE_MS;
    this.#clock = options.clock ?? feature.store.clock;
    this.#onError = options.onError ?? defaultOnError;
  }

  /** Run one reconciliation & TTL-reaping pass (single-flight). */
  reconcile(
    options: { readonly startup?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<TargetReaperReport> {
    if (this.#inFlight) return this.#inFlight;
    const run = this.#reconcileOnce(options);
    this.#inFlight = run;
    return run.finally(() => {
      if (this.#inFlight === run) {
        this.#inFlight = undefined;
      }
    });
  }

  async #reconcileOnce(
    options: { readonly startup?: boolean; readonly signal?: AbortSignal },
  ): Promise<TargetReaperReport> {
    const signal = options.signal
      ? AbortSignal.any([this.#shutdown.signal, options.signal])
      : this.#shutdown.signal;
    const now = this.#clock();
    const installID = this.feature.store.installation();

    let destroyingRecovered = 0;
    let expiredDestroyed = 0;
    let failedDestroyed = 0;
    let stuckDestroyed = 0;
    let orphansDestroyed = 0;
    let errors = 0;

    // 1. On startup, finish any rows left in `destroying` from a prior crash.
    if (options.startup) {
      for (const row of this.feature.store.listDestroyingForks()) {
        if (signal.aborted) break;
        try {
          const result = await this.feature.destroyFork(row.id, {
            allowRetryDestroying: true,
            signal,
          });
          if (result.destroyed) destroyingRecovered++;
        } catch (error) {
          errors++;
          this.#onError(`recover-destroying:${row.id}`, error);
        }
      }
    }

    // 2. Destroy forks whose TTL has expired.
    for (const row of this.feature.store.listExpiredForks(now)) {
      if (signal.aborted) break;
      try {
        const result = await this.feature.destroyFork(row.id, { signal });
        if (result.destroyed) expiredDestroyed++;
      } catch (error) {
        errors++;
        this.#onError(`expire:${row.id}`, error);
      }
    }

    // 3. Retry destruction of rows left in `failed`.
    for (const row of this.feature.store.listFailedForks()) {
      if (signal.aborted) break;
      try {
        const result = await this.feature.destroyFork(row.id, { signal });
        if (result.destroyed) failedDestroyed++;
      } catch (error) {
        errors++;
        this.#onError(`retry-failed:${row.id}`, error);
      }
    }

    // 4. Identify stuck `creating` intent rows and reconcile provider-managed orphans.
    const stuckRows = options.startup
      ? this.feature.store.listForks({ state: "creating" })
      : this.feature.store.listStuckCreating(now - this.#stuckCreatingGraceMs);
    const stuckMap = new Map(stuckRows.map((row) => [row.id, row]));
    if (!options.startup) {
      for (const row of this.feature.store.listForks({ state: "creating" })) {
        if (row.ttlExpiresAt <= now) {
          stuckMap.set(row.id, row);
        }
      }
    }

    const failedListPools = new Set<string>();
    const scanGroups = groupPoolsByScanScope(
      this.feature.listPools(),
      (kind) => this.feature.provider(kind),
    );
    for (const group of scanGroups) {
      if (signal.aborted) break;
      const { representative: pool, provider, poolIDs } = group;
      try {
        const managed = await provider.pool!.listManaged!(
          pool,
          installID,
          signal,
        );
        for (const item of managed) {
          if (signal.aborted) break;
          const dbFork = this.feature.store.getFork(item.instanceID);
          if (!dbFork) {
            try {
              await provider.pool!.destroy(
                item.destroyMeta,
                item.externalRef,
                signal,
              );
              orphansDestroyed++;
            } catch (error) {
              errors++;
              this.#onError(`orphan:${pool.id}:${item.instanceID}`, error);
            }
            continue;
          }
          if (stuckMap.has(dbFork.id)) {
            stuckMap.delete(dbFork.id);
            this.feature.store.markForkFailed(
              dbFork.id,
              dbFork.externalRef ? undefined : {
                externalRef: item.externalRef,
                destroyMeta: item.destroyMeta,
              },
            );
            try {
              const result = await this.feature.destroyFork(dbFork.id, {
                signal,
              });
              if (result.destroyed) stuckDestroyed++;
            } catch (error) {
              errors++;
              this.#onError(`stuck-creating:${dbFork.id}`, error);
            }
          }
        }
      } catch (error) {
        errors++;
        for (const id of poolIDs) failedListPools.add(id);
        this.#onError(`list-managed:${pool.id}`, error);
      }
    }

    // 5. Clean up remaining stuck `creating` rows that had no provider-side resource.
    for (const row of stuckMap.values()) {
      if (signal.aborted) break;
      if (failedListPools.has(row.poolID)) continue;
      try {
        const result = await this.feature.destroyFork(row.id, { signal });
        if (result.destroyed) stuckDestroyed++;
      } catch (error) {
        errors++;
        this.#onError(`stuck-intent:${row.id}`, error);
      }
    }

    return {
      expiredDestroyed,
      failedDestroyed,
      stuckDestroyed,
      orphansDestroyed,
      destroyingRecovered,
      errors,
    };
  }

  /** Start the periodic reaper timer and optionally run the startup
   *  reconciliation pass asynchronously without blocking HTTP port binding. */
  start(options: { readonly startupReconcile?: boolean } = {}): void {
    if (this.#stopped) return;
    if (options.startupReconcile) {
      void this.reconcile({ startup: true }).catch((error) => {
        if (!this.#stopped) this.#onError("startup", error);
      });
    }
    if (this.#timer !== undefined || this.#intervalMs <= 0) {
      return;
    }
    this.#timer = setInterval(() => {
      if (!this.#stopped) {
        void this.reconcile();
      }
    }, this.#intervalMs);
  }

  /** Stop the periodic reaper timer and wait for any in-flight reconciliation pass. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#shutdown.abort();
    if (this.#inFlight) {
      await this.#inFlight.catch(() => {});
    }
  }
}
