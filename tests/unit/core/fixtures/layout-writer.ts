// SPDX-License-Identifier: LGPL-3.0-only
import {
  Prefs,
  prefsMigrations,
  Requests,
  requestsMigrations,
  type RequestWriteCommands,
  requestWriteRegistry,
  runWriterWorker,
} from "@otk/store";
import { prefsOptions } from "../../../../core/features/prefs.ts";
import {
  type LayoutCompletionCommands,
  layoutCompletionRegistry,
} from "../../../../core/storage/layout-commands.ts";

export type Commands = LayoutCompletionCommands & RequestWriteCommands;
export type Config = { control: string };
type Scope = NonNullable<
  Parameters<typeof runWriterWorker<Commands, Config>>[1]
>;

function holdLayoutAcknowledgement(): Scope {
  let control: BroadcastChannel;
  let hold: number | undefined;
  let held: Parameters<Scope["post"]>[0] | undefined;
  return {
    listen(receive) {
      globalThis.onmessage = ({ data }) => {
        if (data.t === "start") {
          control = new BroadcastChannel(data.options.config.control);
          control.onmessage = function releaseLayoutAck({ data }) {
            if (data !== "release" || !held) return;
            globalThis.postMessage(held);
            held = undefined;
          };
        }
        if (
          data.t === "write" && data.command.name === "layout.patch" &&
          data.command.input.key.intent_key === "held"
        ) hold = data.sequence;
        receive(data);
      };
    },
    post(reply) {
      if (reply.t === "committed" && reply.sequence === hold) {
        held = reply;
        control.postMessage("committed-without-ack");
      } else globalThis.postMessage(reply);
    },
    close() {
      control.close();
      globalThis.close();
    },
  };
}

runWriterWorker<Commands, Config>({
  migrations: [prefsMigrations, requestsMigrations, {
    feature: "layout_fixture",
    migrations: [{
      version: 1,
      sql: `CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fixture_child(parent INTEGER REFERENCES fixture_parent(id)
        DEFERRABLE INITIALLY DEFERRED);`,
    }],
  }],
  registry(db) {
    const requests = new Requests(db);
    const layout = layoutCompletionRegistry(
      new Prefs(db, prefsOptions),
      requests,
    );
    return {
      ...requestWriteRegistry(requests),
      ...layout,
      "layout.patch": function failLayoutAtCommit(input, tx) {
        const changed = layout["layout.patch"](input, tx);
        if (input.key.intent_key === "fail-commit") {
          db.connection.exec("INSERT INTO fixture_child VALUES(1)");
        }
        return changed;
      },
    };
  },
}, holdLayoutAcknowledgement());
