// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  CreateReader,
  Reader,
  ReaderHost,
  ReaderReadInput,
  ReaderReportInput,
  ReaderScanInput,
  ReaderScanResult,
} from "@otk/contract";
import type { DigestExecution } from "@otk/harness";
import type { ReaderReadResult } from "./reader-generations.ts";

export interface ReaderComposition {
  name: string;
  createReader: CreateReader;
}

/** A registration name is a composition key, never a path to import. */
export function resolveReader(
  composition: readonly ReaderComposition[],
  name: string,
): CreateReader {
  const matches = composition.filter(function named(module) {
    return module.name === name;
  });
  if (matches.length !== 1) throw new Error("Reader not uniquely registered");
  return matches[0].createReader;
}

function readerCall(signal: AbortSignal, turn: DigestExecution): Call {
  return {
    signal,
    operation: {
      intent: "reader",
      beforeEffect() {
        return Promise.reject(new Error("Reader calls cannot declare effects"));
      },
      checkpoint() {
        return Promise.reject(
          new Error("Reader calls do not checkpoint effects"),
        );
      },
      progress() {},
      wait({ until }) {
        return turn.wait(until);
      },
    },
  };
}

/** Worker-local reader invocation. The scheduler admits calls and publishes
 * batches; the adapter never acquires the OTK store or a publication credit. */
export class ReaderExecution {
  readonly #reader: Reader;
  readonly #lifetime = new AbortController();
  readonly #active = new Set<Promise<unknown>>();
  #closed?: Promise<void>;

  constructor(
    make: CreateReader,
    setup: unknown,
    host: ReaderHost,
  ) {
    const { signal } = this.#lifetime;
    this.#reader = make({
      setup,
      host: {
        ...host,
        report(input: ReaderReportInput) {
          if (!signal.aborted) host.report(input);
        },
        sourceChanged(input) {
          if (!signal.aborted) host.sourceChanged(input);
        },
      },
    });
  }

  async #invoke<T>(
    signal: AbortSignal,
    turn: DigestExecution,
    execute: (call: Call) => Promise<T>,
  ): Promise<T> {
    const lifetime = AbortSignal.any([signal, this.#lifetime.signal]);
    lifetime.throwIfAborted();
    const task = execute(readerCall(lifetime, turn));
    this.#active.add(task);
    try {
      const result = await task;
      lifetime.throwIfAborted();
      return result;
    } finally {
      this.#active.delete(task);
    }
  }

  scan(
    input: ReaderScanInput,
    signal: AbortSignal,
    turn: DigestExecution,
  ): Promise<ReaderScanResult> {
    return this.#invoke(signal, turn, (call) => this.#reader.scan(input, call));
  }

  read(
    input: ReaderReadInput,
    signal: AbortSignal,
    turn: DigestExecution,
  ): Promise<ReaderReadResult> {
    return this.#invoke(signal, turn, async (call) => {
      if (!this.#reader.read) return { served: false };
      return { served: true, value: await this.#reader.read(input, call) };
    });
  }

  close(call: Call): Promise<void> {
    if (this.#closed) return this.#closed;
    this.#lifetime.abort();
    return this.#closed = this.#join(call);
  }

  async #join(call: Call): Promise<void> {
    await Promise.allSettled(this.#active);
    await this.#reader.close({}, call);
  }
}
