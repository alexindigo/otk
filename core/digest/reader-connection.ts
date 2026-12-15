// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReaderReadInput,
  ReaderReportInput,
  ReaderScanInput,
  ReaderScanResult,
} from "@otk/contract";
import type { ReaderReadResult } from "./reader-generations.ts";
import type { ReaderReply, ReaderRequest } from "./reader-wire.ts";

type WorkerTransport = Pick<
  Worker,
  "postMessage" | "terminate" | "onmessage" | "onerror"
>;
interface ReaderConnectionOptions {
  name: string;
  setup: unknown;
  generation: number;
  dataDir: string;
  report(input: ReaderReportInput): void;
  sourceChanged(): void;
}

/** A connection is never reused by a different generation. */
export class WorkerReaderConnection {
  #id = 0;
  #closing?: Promise<void>;
  #stopped = Promise.withResolvers<void>();
  #pending = new Map<number, PromiseWithResolvers<ReaderReply>>();
  #failed?: Error;

  constructor(
    readonly worker: WorkerTransport,
    options: ReaderConnectionOptions,
  ) {
    worker.onmessage = ({ data }: MessageEvent<ReaderReply>) => {
      if (data.t === "closed") this.#stopped.resolve();
      if (this.#closing) return;
      switch (data.t) {
        case "report":
          options.report(data.input);
          break;
        case "source-changed":
          options.sourceChanged();
          break;
        case "scan":
        case "read":
          this.#pending.get(data.id)?.resolve(data);
          break;
        case "failed": {
          const error = new Error("Background reader failed");
          if (data.id === undefined) this.#fail(error);
          else this.#pending.get(data.id)?.reject(error);
          break;
        }
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.#fail(new Error("Background reader worker failed"));
      this.#stopped.resolve();
    };
    const { name, setup, generation, dataDir } = options;
    this.#post({ t: "start", name, setup, generation, dataDir });
  }

  #post(message: ReaderRequest): void {
    this.worker.postMessage(message);
  }

  #fail(error: Error): void {
    this.#failed = error;
    for (const request of this.#pending.values()) request.reject(error);
    this.#pending.clear();
  }

  async #request(
    command: { t: "scan"; input: ReaderScanInput } | {
      t: "read";
      input: ReaderReadInput;
    },
    signal: AbortSignal,
  ): Promise<ReaderReply> {
    signal.throwIfAborted();
    if (this.#closing || this.#failed) {
      throw this.#failed ?? new Error("Reader closed");
    }
    const id = ++this.#id;
    const reply = Promise.withResolvers<ReaderReply>();
    const cancel = () => {
      reply.reject(signal.reason);
      if (!this.#closing) this.#post({ t: "cancel", id });
    };
    this.#pending.set(id, reply);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.#post({ ...command, id });
      return await reply.promise;
    } finally {
      this.#pending.delete(id);
      signal.removeEventListener("abort", cancel);
    }
  }

  async scan(
    input: ReaderScanInput,
    signal: AbortSignal,
  ): Promise<ReaderScanResult> {
    const result = await this.#request({ t: "scan", input }, signal);
    if (result.t !== "scan") throw new Error("Invalid reader scan reply");
    return result.value;
  }

  async read(
    input: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<ReaderReadResult> {
    const result = await this.#request({ t: "read", input }, signal);
    if (result.t !== "read") throw new Error("Invalid reader read reply");
    return result.value;
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closing = this.#stopped.promise;
    this.#fail(new Error("Reader closed"));
    this.#post({ t: "close" });
    return this.#closing;
  }

  terminate(): void {
    this.#fail(new Error("Reader terminated"));
    this.worker.terminate();
    this.#stopped.resolve();
  }
}
