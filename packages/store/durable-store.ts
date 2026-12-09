// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import {
  processStorage,
  type StorageAvailability,
  StorageFailure,
} from "./availability.ts";
import { type StoreQueries, WalReader } from "./wal-reader.ts";
import type {
  WriterAck,
  WriterCommand,
  WriterCommands,
  WriterData,
  WriterName,
  WriterStart,
} from "./writer-protocol.ts";
import {
  WriterRejected,
  WriterTransport,
  WriterUnavailable,
} from "./writer-transport.ts";

export type WriterPublication<C extends WriterCommands<C>> = {
  [K in WriterName<C>]: { readonly name: K } & WriterAck<C[K]["result"]>;
}[WriterName<C>];

export interface DurableStoreOptions<
  C extends WriterCommands<C>,
  Reads,
  Config extends WriterData,
> extends WriterStart<Config> {
  readonly workerURL: URL;
  /** Serving-isolate owner for durable DB failures and acknowledged recovery. */
  readonly availability?: StorageAvailability;
  reads(queries: StoreQueries): Reads;
  /** Apply committed facts synchronously. The supplied facts are detached from the reply. */
  apply?(publication: WriterPublication<C>): undefined;
}

interface QueuedWrite {
  dispatch(): Promise<void>;
  reject(error: unknown): void;
}

export type WriterLane = "interactive" | "catchup";

/** Main-isolate owner of acknowledgement visibility and the read-only facade. */
export class DurableStore<
  C extends WriterCommands<C>,
  Reads,
  Config extends WriterData = undefined,
> {
  readonly #queued: Record<WriterLane, QueuedWrite[]> = {
    interactive: [],
    catchup: [],
  };
  #active = false;
  #failure?: WriterUnavailable;
  #closing?: Promise<void>;
  #readerClosed = false;

  private constructor(
    readonly read: Reads,
    apply: DurableStoreOptions<C, Reads, Config>["apply"],
    writer: WriterTransport<C, Config>,
    reader: WalReader,
    availability: StorageAvailability,
    database: string,
  ) {
    this.#apply = apply;
    this.#writer = writer;
    this.#reader = reader;
    this.#availability = availability;
    this.#database = database;
    this.#stopProbe = availability.registerRemoteProbe(database, async () => {
      await this.probe();
    });
  }

  readonly #apply: DurableStoreOptions<C, Reads, Config>["apply"];
  readonly #writer: WriterTransport<C, Config>;
  readonly #reader: WalReader;
  readonly #availability: StorageAvailability;
  readonly #database: string;
  readonly #stopProbe: () => void;

  static async open<
    C extends WriterCommands<C>,
    Reads,
    Config extends WriterData = undefined,
  >(
    options: DurableStoreOptions<C, Reads, Config>,
  ): Promise<DurableStore<C, Reads, Config>> {
    const { statePath, busyms, config, workerURL } = options;
    const writer = await WriterTransport.open<C, Config>(workerURL, {
      statePath,
      busyms,
      config,
    });
    try {
      const reader = new WalReader(statePath, busyms);
      try {
        return new DurableStore(
          options.reads(reader.queries),
          options.apply,
          writer,
          reader,
          options.availability ?? processStorage,
          join(statePath, "otk.db"),
        );
      } catch (error) {
        reader.close();
        throw error;
      }
    } catch (error) {
      await writer.close();
      throw error;
    }
  }

  execute<A extends WriterCommand<C>>(
    command: A,
    lane: WriterLane = "interactive",
  ): Promise<WriterAck<C[A["name"]]["result"]>> {
    if (this.#failure) return Promise.reject(this.#failure);
    let detached: A;
    try {
      detached = structuredClone(command);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#enqueue(
      lane,
      () => this.#writer.execute(detached),
      (ack) => this.#publishCommand(detached, ack),
    );
  }

  /** Commit one real recovery page on the sole writer; never replay a lost ack. */
  probe(lane: WriterLane = "interactive"): Promise<WriterAck<undefined>> {
    return this.#enqueue(
      lane,
      () => this.#writer.probe(),
      () => this.#publishRecovery(),
    );
  }

  #enqueue<T>(
    lane: WriterLane,
    submit: () => Promise<WriterAck<T>>,
    publish: (ack: WriterAck<T>) => void,
  ): Promise<WriterAck<T>> {
    if (this.#failure) return Promise.reject(this.#failure);
    const gate = Promise.withResolvers<WriterAck<T>>();
    const execute = () => this.#executeAcknowledged(submit, publish);
    this.#queued[lane].push({
      async dispatch() {
        try {
          gate.resolve(await execute());
        } catch (error) {
          gate.reject(error);
        }
      },
      reject: gate.reject,
    });
    this.#dispatchNext();
    return gate.promise;
  }

  #dispatchNext(): void {
    if (this.#active || this.#failure) return;
    const queued = this.#queued.interactive.shift() ??
      this.#queued.catchup.shift();
    if (!queued) return;
    this.#active = true;
    void queued.dispatch().finally(() => {
      this.#active = false;
      this.#dispatchNext();
    });
  }

  async #executeAcknowledged<T>(
    submit: () => Promise<WriterAck<T>>,
    publish: (ack: WriterAck<T>) => void,
  ): Promise<WriterAck<T>> {
    this.#reader.pinAcknowledgedSnapshot();
    let ack: WriterAck<T>;
    try {
      ack = await submit();
    } catch (error) {
      if (this.#failure) throw this.#failure;
      if (error instanceof WriterRejected) {
        // Rollback was confirmed; the durable snapshot has not changed.
        this.#releaseSnapshot();
      } else {
        // An unseen commit may already be in WAL. Never unpin this generation.
        this.#fence(
          new WriterUnavailable("Durable writer acknowledgement lost", {
            cause: error,
          }),
        );
      }
      this.#publishStorageFailure(error);
      throw error;
    }
    if (this.#failure) throw this.#failure;
    // No yield between the read visibility edge and application of detached facts.
    // Do not dispatch another command until both edges have run.
    this.#releaseSnapshot();
    try {
      publish(ack);
    } catch (cause) {
      // COMMIT is final. A failed application of facts cannot leave serving reads
      // enabled against projections that may not reflect that commit.
      const error = this.#fence(
        new WriterUnavailable("Cannot apply committed writer facts", { cause }),
      );
      this.#closeReader();
      throw error;
    }
    return ack;
  }

  #publishCommand<A extends WriterCommand<C>>(
    command: A,
    ack: WriterAck<C[A["name"]]["result"]>,
  ): void {
    if (this.#apply) {
      const facts = structuredClone({
        name: command.name,
        ...ack,
      }) as WriterPublication<C>;
      this.#apply(facts);
    }
  }

  #publishStorageFailure(error: unknown): void {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof StorageFailure && cause.database === this.#database) {
      this.#availability.failed(cause);
    }
  }

  #publishRecovery(): void {
    // Only the durable DB recovers here; the serving observation gap and any
    // separate owners' failures still belong to StorageAvailability.
    this.#availability.remote(this.#database, {
      degraded: false,
      gap: this.#availability.status().gap,
    });
  }

  #releaseSnapshot(): void {
    try {
      this.#reader.releaseSnapshot();
    } catch (cause) {
      const error = this.#fence(
        new WriterUnavailable("Cannot release WAL read snapshot", { cause }),
      );
      this.#closeReader();
      throw error;
    }
  }

  #fence(error: WriterUnavailable): WriterUnavailable {
    const failure = this.#failure ??= error;
    this.#stopProbe();
    for (const lane of Object.values(this.#queued)) {
      for (const queued of lane.splice(0)) queued.reject(failure);
    }
    return failure;
  }

  /** The last acknowledged read snapshot is still usable until explicit close. */
  terminate(): void {
    this.#fence(new WriterUnavailable("Durable writer terminated"));
    this.#writer.terminate();
  }

  close(): Promise<void> {
    return this.#closing ??= this.#close();
  }

  async #close(): Promise<void> {
    this.#fence(new WriterUnavailable("Durable store closed"));
    try {
      this.#closeReader();
    } finally {
      await this.#writer.close();
    }
  }

  #closeReader(): void {
    if (this.#readerClosed) return;
    this.#readerClosed = true;
    this.#reader.close();
  }
}
