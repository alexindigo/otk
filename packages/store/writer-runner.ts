// SPDX-License-Identifier: LGPL-3.0-only
import { StorageFailure } from "./availability.ts";
import { OtkDb, type StoreWrite } from "./db.ts";
import type { FeatureMigrations } from "./migrations.ts";
import type { SqliteOptions } from "./sqlite.ts";
import type {
  FromWriter,
  ToWriter,
  WriterCommand,
  WriterCommands,
  WriterData,
  WriterFault,
  WriterName,
} from "./writer-protocol.ts";

export type WriterRegistry<C extends WriterCommands<C>> = {
  readonly [K in WriterName<C>]: (
    input: C[K]["input"],
    tx: StoreWrite,
  ) => C[K]["result"];
};

/** Worker-local composition: feature objects and migration URLs never cross IPC. */
export interface WriterDefinition<
  C extends WriterCommands<C>,
  Config extends WriterData,
> {
  readonly migrations:
    | readonly FeatureMigrations[]
    | ((config: Config) => readonly FeatureMigrations[]);
  readonly sqlite?: Omit<SqliteOptions, "busyms">;
  registry(db: OtkDb, config: Config): WriterRegistry<C>;
}

/** Kept separate from dispatch so fixtures can hold replies, not transactions. */
export interface WriterWorkerScope<
  C extends WriterCommands<C>,
  Config extends WriterData,
> {
  listen(receive: (message: ToWriter<C, Config>) => void): void;
  post(reply: FromWriter): void;
  close(): void;
}

type WriterReply<T = FromWriter> = T extends FromWriter
  ? Omit<T, "run" | "sequence">
  : never;

function workerScope<
  C extends WriterCommands<C>,
  Config extends WriterData,
>(): WriterWorkerScope<C, Config> {
  return {
    listen(receive) {
      globalThis.onmessage = ({ data }: MessageEvent<ToWriter<C, Config>>) =>
        receive(data);
      globalThis.onmessageerror = () => {
        throw new Error("Invalid durable writer command message");
      };
    },
    post(reply) {
      globalThis.postMessage(reply);
    },
    close() {
      globalThis.close();
    },
  };
}

function writerFault(error: unknown): WriterFault {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof StorageFailure && {
      storage: {
        problem: error.problem,
        database: error.database,
        operation: error.operation,
      },
    }),
  };
}

/** Observe the existing OtkDb.write/SqliteDb.transaction COMMIT, not a second implementation. */
function observeCommit(db: OtkDb): { commitMs?: number } {
  const timing: { commitMs?: number } = {};
  const exec = db.connection.exec;
  db.connection.exec = function timedWriterExec(sql: string): void {
    if (sql !== "COMMIT") return exec(sql);
    const started = performance.now();
    try {
      exec(sql);
    } finally {
      timing.commitMs = performance.now() - started;
    }
  };
  return timing;
}

function executeWriterCommand<C extends WriterCommands<C>>(
  db: OtkDb,
  registry: WriterRegistry<C>,
  command: WriterCommand<C>,
): WriterData {
  if (!Object.hasOwn(registry, command.name)) {
    throw new Error(`Unknown durable writer command: ${command.name}`);
  }
  return db.write((tx) => {
    // Detach/verify the result while a bad result can still roll the write back.
    return structuredClone(registry[command.name](command.input, tx));
  });
}

function executeWriterProbe(db: OtkDb): undefined {
  // The recovery probe bypasses the failed-connection latch and owns its own
  // transaction. A generic write scope would reject before reaching it.
  db.probe();
  return undefined;
}

/** Install the single synchronous SQLite owner in the dedicated worker. */
export function runWriterWorker<
  C extends WriterCommands<C>,
  Config extends WriterData = undefined,
>(
  definition: WriterDefinition<C, Config>,
  scope: WriterWorkerScope<C, Config> = workerScope<C, Config>(),
): void {
  let run: string | undefined;
  let lastSequence = 0;
  let db: OtkDb | undefined;
  let registry: WriterRegistry<C>;
  let commit: ReturnType<typeof observeCommit>;

  function receiveWriterCommand(message: ToWriter<C, Config>): void {
    const { run: generation, sequence } = message;
    if (
      message.t === "start"
        ? run !== undefined
        : generation !== run || sequence <= lastSequence
    ) {
      return;
    }
    lastSequence = sequence;
    function reply(value: WriterReply): void {
      scope.post({ ...value, run: generation, sequence });
    }
    try {
      if (message.t === "start") {
        run = generation;
        const { statePath, busyms, config } = message.options;
        const migrations = typeof definition.migrations === "function"
          ? definition.migrations(config)
          : definition.migrations;
        db = new OtkDb(statePath, migrations, {
          ...definition.sqlite,
          busyms,
        });
        registry = Object.freeze(definition.registry(db, config));
        commit = observeCommit(db);
        reply({ t: "ready" });
        return;
      }
      if (!db) throw new Error("Durable writer is not open");
      if (message.t === "stop") {
        db.close();
        db = undefined;
        reply({ t: "stopped" });
        scope.close();
        return;
      }
      commit.commitMs = undefined;
      const started = performance.now();
      let value: WriterData;
      try {
        value = message.t === "probe"
          ? executeWriterProbe(db)
          : executeWriterCommand(db, registry, message.command);
      } catch (error) {
        // A failed rollback leaves the owner indeterminate, not ready for reuse.
        if (db.connection.isTransaction) throw error;
        reply({
          t: "rejected",
          fault: writerFault(error),
          timing: { workerMs: performance.now() - started, ...commit },
        });
        return;
      }
      if (commit.commitMs === undefined) {
        throw new Error("Durable writer missed the COMMIT boundary");
      }
      reply({
        t: "committed",
        ack: {
          value,
          timing: {
            workerMs: performance.now() - started,
            commitMs: commit.commitMs,
          },
        },
      });
    } catch (error) {
      let failure = error;
      try {
        db?.close();
      } catch (cleanup) {
        failure = new AggregateError(
          [error, cleanup],
          "Durable writer cleanup failed",
          {
            cause: error,
          },
        );
      }
      db = undefined;
      reply({ t: "fatal", fault: writerFault(failure) });
      scope.close();
    }
  }
  scope.listen(receiveWriterCommand);
}
