// SPDX-License-Identifier: LGPL-3.0-only
import type {
  BackgroundIndexCapability,
  ReaderReadInput,
  ReaderReportInput,
  ReaderScanInput,
  ReaderScanResult,
} from "@otk/contract";
import { joinReaderWorker } from "./reader-join.ts";
import { prepareReaderSetup } from "./reader-setup.ts";

interface ReaderConnection {
  scan?(input: ReaderScanInput, signal: AbortSignal): Promise<ReaderScanResult>;
  read(input: ReaderReadInput, signal: AbortSignal): Promise<ReaderReadResult>;
  close(): Promise<void>;
  terminate(): void;
}

export type ReaderReadResult = { served: false } | {
  served: true;
  value: unknown;
};

interface ReaderGenerationOptions {
  name: string;
  capability: BackgroundIndexCapability;
  spawn(input: {
    name: string;
    generation: number;
    setup: unknown;
    report(input: ReaderReportInput): void;
    sourceChanged(): void;
  }): ReaderConnection;
  report(input: ReaderReportInput): void;
  diagnostic(error: unknown): void;
  joinTimeoutMs?: number;
  scanBudget?: ReaderScanInput["budget"];
}

interface AdmittedGeneration {
  lifetime: AbortController;
  connection?: ReaderConnection;
}

/** Serving-side authority: invalidate immediately, then close before replacing. */
export class ReaderGenerations {
  #serial = 0;
  #pending = Promise.resolve();
  #generation?: AdmittedGeneration;
  #stopped?: Promise<void>;

  constructor(readonly options: ReaderGenerationOptions) {}

  replace(): Promise<void> {
    if (this.#stopped) return this.#stopped;
    const previous = this.#generation;
    previous?.lifetime.abort();
    const active: AdmittedGeneration = { lifetime: new AbortController() };
    const generation = ++this.#serial;
    this.#generation = active;
    const schedule = this.#pending.then(async () => {
      await this.#close(previous);
      const { signal } = active.lifetime;
      if (signal.aborted) return;
      const setup = await prepareReaderSetup(this.options.capability, {
        signal,
      })
        .catch(function setupFailed(error) {
          if (!signal.aborted) throw error;
        });
      if (signal.aborted) return;
      const { options } = this;
      const replace = () => this.replace();
      active.connection = options.spawn({
        name: options.name,
        generation,
        setup,
        report(input) {
          if (!signal.aborted) options.report(input);
        },
        sourceChanged() {
          if (!signal.aborted) void replace().catch(options.diagnostic);
        },
      });
      if (options.scanBudget && active.connection.scan) {
        void this.#scanGeneration(active, options.scanBudget).catch(
          function failedScan(error) {
            if (!signal.aborted) options.diagnostic(error);
          },
        );
      }
    });
    this.#pending = schedule.catch(function retainQueue() {});
    return schedule;
  }

  async read(
    input: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<ReaderReadResult> {
    signal.throwIfAborted();
    const active = this.#generation;
    if (!active || !this.options.capability.reads?.includes(input.member)) {
      return { served: false };
    }
    const call = AbortSignal.any([signal, active.lifetime.signal]);
    try {
      await this.#pending;
      call.throwIfAborted();
      const result = await active.connection?.read(input, call);
      call.throwIfAborted();
      return result ?? { served: false };
    } catch (error) {
      signal.throwIfAborted();
      if (active.lifetime.signal.aborted) return { served: false };
      throw error;
    }
  }

  async scan(
    input: ReaderScanInput,
    signal: AbortSignal,
  ): Promise<ReaderScanResult | undefined> {
    signal.throwIfAborted();
    const active = this.#generation;
    if (!active) return;
    const call = AbortSignal.any([signal, active.lifetime.signal]);
    await this.#pending;
    call.throwIfAborted();
    const result = await active.connection?.scan?.(input, call);
    call.throwIfAborted();
    return result;
  }

  async #scanGeneration(
    active: AdmittedGeneration,
    budget: ReaderScanInput["budget"],
  ): Promise<void> {
    const { signal } = active.lifetime;
    let cursor: string | undefined;
    while (!signal.aborted) {
      const result = await this.scan({ cursor, budget }, signal);
      if (!result || result.done) return;
      cursor = result.cursor;
    }
  }

  stop(): Promise<void> {
    if (this.#stopped) return this.#stopped;
    const active = this.#generation;
    this.#generation = undefined;
    active?.lifetime.abort();
    return this.#stopped = this.#pending.then(() => this.#close(active));
  }

  async #close(generation: AdmittedGeneration | undefined): Promise<void> {
    const worker = generation?.connection;
    if (!worker) return;
    try {
      if (
        await joinReaderWorker(
          worker.close(),
          worker,
          this.options.joinTimeoutMs,
        ) === "terminated"
      ) this.options.diagnostic(new Error("Reader shutdown timed out"));
    } catch (error) {
      this.options.diagnostic(error);
    }
  }
}
