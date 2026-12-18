// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetsFeature } from "./targets.ts";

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

    // 1. Retry interrupted destructions, including failed finalization writes.
    for (const row of this.feature.store.listDestroyingForks()) {
      if (signal.aborted) break;
      try {
        const result = await this.feature.destroyFork(row.id, {
          expectedState: "destroying",
          signal,
        });
        if (result.destroyed) destroyingRecovered++;
      } catch (error) {
        errors++;
        this.#onError(`recover-destroying:${row.id}`, error);
      }
    }

    // 2. Destroy forks whose TTL has expired.
    for (const row of this.feature.store.listExpiredForks(now)) {
      if (signal.aborted) break;
      try {
        const result = await this.feature.destroyFork(row.id, {
          expectedState: row.state,
          signal,
        });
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
        const result = await this.feature.destroyFork(row.id, {
          expectedState: "failed",
          signal,
        });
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
    for (const pool of this.feature.listPools()) {
      if (signal.aborted) break;
      const provider = this.feature.provider(pool.provider);
      if (!provider?.pool?.listManaged) continue;
      try {
        const managed = await provider.pool.listManaged(
          pool,
          installID,
          signal,
        );
        for (const item of managed) {
          if (signal.aborted) break;
          const dbFork = this.feature.store.getFork(item.instanceID);
          if (!dbFork) {
            try {
              await provider.pool.destroy(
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
          if (dbFork.poolID === pool.id && stuckMap.has(dbFork.id)) {
            stuckMap.delete(dbFork.id);
            try {
              const result = await this.feature.destroyFork(dbFork.id, {
                expectedState: "creating",
                managedResource: item,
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
        failedListPools.add(pool.id);
        this.#onError(`list-managed:${pool.id}`, error);
      }
    }

    // 5. Clean up remaining stuck `creating` rows that had no provider-side resource.
    for (const row of stuckMap.values()) {
      if (signal.aborted) break;
      if (failedListPools.has(row.poolID)) continue;
      try {
        const result = await this.feature.destroyFork(row.id, {
          expectedState: "creating",
          signal,
        });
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

  /** Start the periodic reaper timer. */
  start(): void {
    if (this.#stopped || this.#timer !== undefined || this.#intervalMs <= 0) {
      return;
    }
    this.#timer = setInterval(() => {
      if (!this.#stopped) {
        void this.reconcile().catch((error) =>
          this.#onError("periodic-reconcile", error)
        );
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
