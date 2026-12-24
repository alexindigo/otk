// SPDX-License-Identifier: LGPL-3.0-only
import { runServingTurn, waitServingDuty } from "@otk/harness";
import type { PluginRetirements } from "@otk/store";
import { readAreaRecord, syncArea } from "../digest/reader-storage.ts";
import { recordsImported } from "../reports/instance-storage.ts";

/** Records removed by one step. The serving thread runs it, and records of a few
 * kilobytes each may first have to be read from disk. */
export const RETIREMENT_BATCH = 250;

/** Whether the area at this path, as it is on disk now, took over the records. */
export function areaOwnsRecords(area: string): boolean {
  return readAreaRecord(area, recordsImported) === true;
}

/** Steps leave the thread to other work; a failing store is retried slowly. */
export function retirementDelay(failures: number): number {
  return Math.min(60_000, 100 * 2 ** Math.min(failures, 10));
}

export interface NamespaceRetirementOptions {
  diagnostic(text: string, error?: unknown): void;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  sync?(area: string): Promise<void>;
}

/** Removes a plugin namespace from the serving store after the instance's own
 * area took over its records: one bounded batch per serving turn. */
export class NamespaceRetirement {
  /** Namespace to the area of the same instance, next one first. */
  #pending = new Map<string, { area: string; synced: boolean }>();
  #life = new AbortController();
  #running?: Promise<void>;

  constructor(
    readonly records: Pick<PluginRetirements, "completed" | "removeBatch">,
    readonly options: NamespaceRetirementOptions,
  ) {}

  /** Call only once the area's import has committed. */
  retire(namespace: string, area: string): void {
    if (this.#life.signal.aborted) return;
    this.#pending.set(namespace, { area, synced: false });
    this.#running ??= this.#run(this.#life.signal);
  }

  /** At most one batch, for the namespace whose turn it is. */
  async step(): Promise<void> {
    const next = this.#pending.entries().next().value;
    if (!next) return;
    const [namespace, { area }] = next;
    let { synced } = next[1];
    this.#pending.delete(namespace);
    let more = true;
    try {
      if (this.records.completed(namespace)) {
        more = false;
        return;
      }
      // Both stores may lose their latest commits in a power failure. The
      // copies must be on disk before the first original goes.
      if (!synced) {
        await (this.options.sync ?? syncArea)(area);
        synced = true;
      }
      more = await runServingTurn(
        () => this.#removeBatch(namespace, area),
        this.#life.signal,
      );
    } finally {
      // A failing namespace goes to the back and does not hold up the others.
      // A request made meanwhile is newer and stays.
      if (more && !this.#pending.has(namespace)) {
        this.#pending.set(namespace, { area, synced });
      }
    }
  }

  /** The area is checked in the same turn as the removal. A missing or replaced
   * one keeps what is left until a later start. Returns whether more remains. */
  #removeBatch(namespace: string, area: string): boolean {
    if (!areaOwnsRecords(area)) {
      this.options.diagnostic(
        `Kept stored records of ${namespace}: ${area} does not hold them`,
      );
      return false;
    }
    return !this.records.removeBatch(namespace, RETIREMENT_BATCH).completed;
  }

  async #run(signal: AbortSignal): Promise<void> {
    const wait = this.options.wait ?? waitServingDuty;
    let failures = 0;
    try {
      while (this.#pending.size) {
        await wait(retirementDelay(failures), signal);
        try {
          await this.step();
          failures = 0;
        } catch (error) {
          signal.throwIfAborted();
          if (!failures++) {
            this.options.diagnostic("Removing imported records", error);
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.#running = undefined;
    }
  }

  async close(): Promise<void> {
    this.#life.abort();
    await this.#running;
  }
}
