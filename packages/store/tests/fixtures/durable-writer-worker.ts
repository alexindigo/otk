// SPDX-License-Identifier: LGPL-3.0-only
import {
  runWriterWorker,
  type WriterRegistry,
  type WriterWorkerScope,
} from "../../writer-runner.ts";
import type { FromWriter, ToWriter } from "../../writer-protocol.ts";
import type { OtkDb } from "../../db.ts";
import type {
  FixtureCommands,
  FixtureConfig,
} from "./durable-writer-commands.ts";

function fixtureRegistry(db: OtkDb): WriterRegistry<FixtureCommands> {
  const insert = db.connection.prepare("INSERT INTO fixture_item VALUES(?)");
  const invalid = db.connection.prepare("INSERT INTO fixture_child VALUES(?)");
  const overflow = db.connection.prepare(
    "INSERT INTO fixture_item VALUES(zeroblob(1048576))",
  );
  function append(input: { label: string }): { label: string } {
    insert.run(input.label);
    return { label: input.label };
  }
  function rejectAtCommit(input: { label: string }): { label: string } {
    const effect = append(input);
    invalid.run(input.label);
    // The deferred FK is checked by COMMIT, not by either of these statements.
    return effect;
  }
  function exhaustStorage(input: { label: string }): { label: string } {
    const effect = append(input);
    overflow.run();
    return effect;
  }
  return {
    "append": append,
    "append.held": append,
    "append.invalid": rejectAtCommit,
    "append.overflow": exhaustStorage,
  };
}

function gatedWorkerScope(
  connection: () => OtkDb["connection"],
): WriterWorkerScope<FixtureCommands, FixtureConfig> {
  let control: BroadcastChannel;
  let hold: number | undefined;
  let held: Extract<FromWriter, { t: "committed" }> | undefined;
  let previous: Extract<FromWriter, { t: "committed" }> | undefined;

  function handleFixtureControl(event: MessageEvent<string>): void {
    if (event.data === "limit-pages" || event.data === "restore-pages") {
      const db = connection();
      const pages = event.data === "limit-pages"
        ? db.prepare("PRAGMA page_count").get()!.page_count
        : 1073741823;
      db.exec(`PRAGMA max_page_count=${pages}`);
      control.postMessage(event.data);
      return;
    }
    if (event.data !== "release" || !held) return;
    globalThis.postMessage(held);
    previous = held;
    held = undefined;
  }

  return {
    listen(receive) {
      globalThis.onmessage = (
        { data }: MessageEvent<ToWriter<FixtureCommands, FixtureConfig>>,
      ) => {
        if (data.t === "start") {
          control = new BroadcastChannel(data.options.config.control);
          control.onmessage = handleFixtureControl;
        }
        if (
          data.t === "probe" ||
          (data.t === "write" && data.command.name === "append.held")
        ) {
          hold = data.sequence;
        }
        receive(data);
      };
    },
    post(reply) {
      if (reply.t === "committed" && reply.sequence === hold) {
        // Deliberately offer plausible replies before allowing the real one.
        if (previous) globalThis.postMessage(previous);
        globalThis.postMessage({
          ...reply,
          run: "retired-generation",
          ack: { ...reply.ack, value: { label: "retired" } },
        });
        held = reply;
        // runWriterWorker has returned from the SQLite COMMIT. Only the
        // delivery is held; neither isolate waits with a write transaction open.
        control.postMessage("committed-without-ack");
        return;
      }
      if (reply.t === "committed") previous = reply;
      if (reply.t === "stopped" && held) globalThis.postMessage(held);
      globalThis.postMessage(reply);
    },
    close() {
      control.close();
      globalThis.close();
    },
  };
}

let fixtureDb: OtkDb;

function fixtureConnection(): OtkDb["connection"] {
  return fixtureDb.connection;
}

runWriterWorker<FixtureCommands, FixtureConfig>({
  migrations: [{
    feature: "writer_fixture",
    migrations: [{
      version: 1,
      sql: `CREATE TABLE fixture_item(label TEXT PRIMARY KEY);
        CREATE TABLE fixture_parent(label TEXT PRIMARY KEY);
        CREATE TABLE fixture_child(label TEXT NOT NULL REFERENCES fixture_parent(label)
          DEFERRABLE INITIALLY DEFERRED);`,
    }],
  }],
  registry(db) {
    fixtureDb = db;
    return fixtureRegistry(db);
  },
}, gatedWorkerScope(fixtureConnection));
