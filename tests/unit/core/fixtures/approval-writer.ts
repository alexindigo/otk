// SPDX-License-Identifier: LGPL-3.0-only
import {
  permissionMigrations,
  PermissionStore,
  Requests,
  requestsMigrations,
  type RequestWriteCommands,
  requestWriteRegistry,
  runWriterWorker,
} from "@otk/store";
import {
  type ApprovalWriteCommands,
  approvalWriteRegistry,
} from "../../../../core/features/approval-writes.ts";

export type Commands = ApprovalWriteCommands & RequestWriteCommands;
export type Config = {
  control: string;
  hold: (keyof ApprovalWriteCommands)[];
  fail?:
    | "permission.auto"
    | "permission.activity.start"
    | "permission.activity.finish";
};
type Scope = NonNullable<
  Parameters<typeof runWriterWorker<Commands, Config>>[1]
>;

function holdApprovalAcks(): Scope {
  let channel: BroadcastChannel;
  let config: Config;
  let command: string | undefined;
  let held: Parameters<Scope["post"]>[0] | undefined;
  return {
    listen(receive) {
      globalThis.onmessage = ({ data }) => {
        if (data.t === "start") {
          config = data.options.config;
          channel = new BroadcastChannel(config.control);
          channel.onmessage = function releaseApprovalAck({ data }) {
            if (data !== "release" || !held) return;
            globalThis.postMessage(held);
            held = undefined;
          };
        }
        command = data.t === "write" ? data.command.name : undefined;
        receive(data);
      };
    },
    post(reply) {
      if (
        reply.t === "committed" && config.hold.some((name) => name === command)
      ) {
        held = reply;
        channel.postMessage(command);
      } else globalThis.postMessage(reply);
    },
    close() {
      channel?.close();
      globalThis.close();
    },
  };
}

runWriterWorker<Commands, Config>({
  migrations: [permissionMigrations, requestsMigrations, {
    feature: "approval_fixture",
    migrations: [{
      version: 1,
      sql: `CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_child(parent INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);`,
    }],
  }],
  registry(db, config) {
    const requests = new Requests(db);
    const approvals = approvalWriteRegistry(new PermissionStore(db), requests);
    function failAtCommit(name: keyof ApprovalWriteCommands): void {
      if (config.fail === name) {
        db.connection.exec("INSERT INTO fixture_child VALUES(1)");
      }
    }
    return {
      ...requestWriteRegistry(requests),
      ...approvals,
      "permission.auto": function gatedSessionChoice(input, tx) {
        const value = approvals["permission.auto"](input, tx);
        failAtCommit("permission.auto");
        return value;
      },
      "permission.activity.start": function gatedActivityStart(input, tx) {
        const value = approvals["permission.activity.start"](input, tx);
        failAtCommit("permission.activity.start");
        return value;
      },
      "permission.activity.finish": function gatedActivityFinish(input, tx) {
        const value = approvals["permission.activity.finish"](input, tx);
        failAtCommit("permission.activity.finish");
        return value;
      },
    };
  },
}, holdApprovalAcks());
