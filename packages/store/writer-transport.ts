// SPDX-License-Identifier: LGPL-3.0-only
import { StorageFailure } from "./availability.ts";
import type {
  FromWriter,
  ToWriter,
  WriterAck,
  WriterCommand,
  WriterCommands,
  WriterData,
  WriterFault,
  WriterOperation,
  WriterStart,
  WriterTiming,
} from "./writer-protocol.ts";

export class WriterRejected extends Error {
  constructor(fault: WriterFault, readonly timing: WriterTiming) {
    super(fault.message, { cause: writerFaultCause(fault) });
    this.name = "WriterRejected";
  }
}

/** No success acknowledgement was received. Never replay a submitted command. */
export class WriterUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WriterUnavailable";
  }
}

function writerFaultCause(fault: WriterFault): StorageFailure | undefined {
  const storage = fault.storage;
  if (storage) {
    return new StorageFailure(
      storage.problem,
      storage.database,
      storage.operation,
      new Error(fault.message),
    );
  }
}

/** One worker generation. Retirement is final and never replays writes. */
export class WriterTransport<
  C extends WriterCommands<C>,
  Config extends WriterData = undefined,
> {
  readonly #run = crypto.randomUUID();
  #worker?: Worker;
  #sequence = 0;
  #ready = Promise.withResolvers<void>();
  #pending = new Map<number, PromiseWithResolvers<WriterAck<WriterData>>>();
  #stopping?: { sequence: number; gate: PromiseWithResolvers<void> };
  #closing?: Promise<void>;
  #failure?: WriterUnavailable;

  private constructor(workerURL: URL, options: WriterStart<Config>) {
    const worker = this.#worker = new Worker(workerURL, {
      type: "module",
      name: "otk-db-writer",
    });
    worker.onmessage = ({ data }: MessageEvent<FromWriter>) => {
      this.#receive(worker, data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.terminate(event.message || "Durable writer failed");
    };
    worker.onmessageerror = () => {
      this.terminate("Invalid durable writer reply");
    };
    try {
      worker.postMessage(
        {
          t: "start",
          run: this.#run,
          sequence: 0,
          options,
        } satisfies ToWriter<C, Config>,
      );
    } catch (cause) {
      this.#retire(
        new WriterUnavailable("Cannot start durable writer", { cause }),
      );
    }
  }

  static async open<
    C extends WriterCommands<C>,
    Config extends WriterData = undefined,
  >(
    workerURL: URL,
    options: WriterStart<Config>,
  ): Promise<WriterTransport<C, Config>> {
    const transport = new WriterTransport<C, Config>(workerURL, options);
    await transport.#ready.promise;
    return transport;
  }

  #receive(worker: Worker, reply: FromWriter): void {
    if (worker !== this.#worker || reply?.run !== this.#run) return;
    if (reply.t === "fatal") {
      this.#retire(
        new WriterUnavailable(reply.fault.message, {
          cause: writerFaultCause(reply.fault),
        }),
      );
      return;
    }
    if (reply.sequence === 0 && reply.t === "ready") {
      this.#ready.resolve();
      return;
    }
    if (reply.t === "stopped") {
      if (this.#stopping?.sequence === reply.sequence) {
        this.#stopping.gate.resolve();
      }
      return;
    }
    if (reply.t !== "committed" && reply.t !== "rejected") return;
    const pending = this.#pending.get(reply.sequence);
    if (!pending) return;
    this.#pending.delete(reply.sequence);
    if (reply.t === "committed") pending.resolve(reply.ack);
    else pending.reject(new WriterRejected(reply.fault, reply.timing));
  }

  execute<A extends WriterCommand<C>>(
    command: A,
  ): Promise<WriterAck<C[A["name"]]["result"]>> {
    return this.#send({ t: "write", command });
  }

  probe(): Promise<WriterAck<undefined>> {
    return this.#send({ t: "probe" });
  }

  #send<T extends WriterData>(
    operation: WriterOperation<C>,
  ): Promise<WriterAck<T>> {
    const worker = this.#worker;
    if (!worker || this.#failure) return Promise.reject(this.#failure);
    const sequence = ++this.#sequence;
    const gate = Promise.withResolvers<WriterAck<WriterData>>();
    this.#pending.set(sequence, gate);
    try {
      worker.postMessage(
        {
          ...operation,
          run: this.#run,
          sequence,
        } satisfies ToWriter<C, Config>,
      );
    } catch (error) {
      this.#pending.delete(sequence);
      gate.reject(error);
    }
    // One trusted worker entry point implements the command and probe contracts.
    return gate.promise as Promise<WriterAck<T>>;
  }

  #rejectWrites(error: WriterUnavailable): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  #retire(error: WriterUnavailable): void {
    this.#failure = error;
    const worker = this.#worker;
    this.#worker = undefined;
    this.#ready.reject(error);
    this.#rejectWrites(error);
    this.#stopping?.gate.reject(error);
    worker?.terminate();
  }

  /** Abortive teardown, including unacknowledged outcomes. Use close to join. */
  terminate(message = "Durable writer terminated"): void {
    this.#retire(new WriterUnavailable(message));
  }

  /** Fence publication now; join worker-side SQLite close before resolving. */
  close(): Promise<void> {
    return this.#closing ??= this.#close();
  }

  async #close(): Promise<void> {
    const worker = this.#worker;
    if (!worker) return;
    const error = this.#failure = new WriterUnavailable(
      "Durable writer closed",
    );
    this.#rejectWrites(error);
    const gate = Promise.withResolvers<void>();
    const sequence = ++this.#sequence;
    this.#stopping = { sequence, gate };
    try {
      worker.postMessage(
        {
          t: "stop",
          run: this.#run,
          sequence,
        } satisfies ToWriter<C, Config>,
      );
      await gate.promise;
    } finally {
      this.#stopping = undefined;
      this.#retire(this.#failure ?? error);
    }
  }
}
