// SPDX-License-Identifier: LGPL-3.0-only
import type { LedgerState } from "@otk/protocol";
import {
  promptLedgerMigrations,
  PromptLedgerStore,
  Requests,
  requestsMigrations,
  type RequestWriteCommands,
  requestWriteRegistry,
  runWriterWorker,
} from "@otk/store";
import {
  type PromptWriteCommands,
  promptWriteRegistry,
} from "../../../../core/features/prompt-ledger/writes.ts";

export type Commands = PromptWriteCommands & RequestWriteCommands;
export type Config = { control: string };
type Scope = NonNullable<
  Parameters<typeof runWriterWorker<Commands, Config>>[1]
>;

function holdRecallAck(): Scope {
  let control: BroadcastChannel;
  let hold: number | undefined;
  let held: Parameters<Scope["post"]>[0] | undefined;
  return {
    listen(receive) {
      globalThis.onmessage = ({ data }) => {
        if (data.t === "start") {
          control = new BroadcastChannel(data.options.config.control);
          control.onmessage = function releaseRecallAck({ data }) {
            if (data !== "release" || !held) return;
            globalThis.postMessage(held);
            held = undefined;
          };
        }
        if (
          data.t === "write" &&
          ((data.command.name === "session.outbox.recall" &&
            data.command.input.key.intent_key.startsWith("hold-")) ||
            (data.command.name === "promptLedger.fact" &&
              data.command.input.fact.type === "handoff" &&
              data.command.input.expected.messageID === "held-handoff"))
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
  migrations: [promptLedgerMigrations, requestsMigrations, {
    feature: "prompt_fixture",
    migrations: [{
      version: 1,
      sql: `CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_child(parent INTEGER REFERENCES fixture_parent(id)
      DEFERRABLE INITIALLY DEFERRED);`,
    }],
  }],
  registry(db) {
    const requests = new Requests(db);
    const prompts = promptWriteRegistry(
      new PromptLedgerStore<LedgerState>(db),
      requests,
    );
    return {
      ...requestWriteRegistry(requests),
      ...prompts,
      "session.outbox.recall"(input, tx) {
        const result = prompts["session.outbox.recall"](input, tx);
        if (input.key.intent_key === "fail-recall") {
          db.connection.exec("INSERT INTO fixture_child VALUES(1)");
        }
        return result;
      },
    };
  },
}, holdRecallAck());
