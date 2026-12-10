// SPDX-License-Identifier: LGPL-3.0-only
import {
  Checkouts,
  checkoutsMigrations,
  type ContainerPathOverride,
  type ContainerPathTarget,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  projectsMigrations,
  Requests,
  requestsMigrations,
  type RequestWriteCommands,
  requestWriteRegistry,
  runWriterWorker,
  signingMigrations,
  SigningStore,
} from "@otk/store";
import type {
  ProgramCompletionCommands,
  ProgramMaintenanceCommands,
} from "../../../../core/storage/program-commands.ts";
import type { ProjectOrderChanges } from "../../../../core/storage/durable-commands.ts";
import { createProgramWriter } from "../../../../core/features/programs.ts";
import {
  type ProjectOrderAdmission,
  writeProjectOrderAdmission,
} from "../../../../core/features/project-order-admission.ts";

export type Commands =
  & RequestWriteCommands
  & ProgramCompletionCommands
  & ProgramMaintenanceCommands
  & {
    "fixture.seed": {
      input: undefined;
      result: { project: string; other: string; holder: string };
    };
    "fixture.policy": {
      input: { id: string; holder: string };
      result: undefined;
    };
    "fixture.rank": {
      input: ProjectOrderAdmission;
      result: ProjectOrderChanges;
    };
    "fixture.paths": {
      input: { target: ContainerPathTarget; values: ContainerPathOverride[] };
      result: undefined;
    };
  };
export type Config = { channel: string; hold: string[]; holdBefore?: string };
type Scope = NonNullable<
  Parameters<typeof runWriterWorker<Commands, Config>>[1]
>;

function holdProgramAcks(): Scope {
  let channel: BroadcastChannel;
  let command: string | undefined;
  let held: Parameters<Scope["post"]>[0] | undefined;
  let hold: Set<string>;
  let holdBefore: string | undefined;
  return {
    listen(receive) {
      type Message = Parameters<typeof receive>[0];
      let pending: Message | undefined;
      function dispatch(data: Message) {
        command = data.t === "write" ? data.command.name : undefined;
        receive(data);
      }
      globalThis.onmessage = ({ data }: MessageEvent<Message>) => {
        if (data.t === "start") {
          channel = new BroadcastChannel(data.options.config.channel);
          hold = new Set(data.options.config.hold);
          holdBefore = data.options.config.holdBefore;
          channel.onmessage = function releaseProgramAck({ data }) {
            if (data !== "release") return;
            if (pending) {
              const next = pending;
              pending = undefined;
              dispatch(next);
            } else if (held) {
              globalThis.postMessage(held);
              held = undefined;
            }
          };
        }
        // Hold the command at the worker edge without leaving a transaction open.
        if (data.t === "write" && data.command.name === holdBefore) {
          holdBefore = undefined;
          pending = data;
          channel.postMessage("before-commit");
          return;
        }
        dispatch(data);
      };
    },
    post(reply) {
      if (
        reply.t === "committed" && command && hold.delete(command)
      ) {
        held = reply;
        channel.postMessage("committed");
      } else globalThis.postMessage(reply);
    },
    close() {
      channel?.close();
      globalThis.close();
    },
  };
}

runWriterWorker<Commands, Config>({
  migrations: [
    projectsMigrations,
    programsMigrations,
    signingMigrations,
    checkoutsMigrations,
    requestsMigrations,
  ],
  registry(db) {
    const signing = new SigningStore(db);
    const seedPrograms = new ProgramStore(db);
    const order = new ProjectOrderStore(db);
    const requests = new Requests(db);
    const checkouts = new Checkouts(db);
    const programs = createProgramWriter(
      db,
      order,
      signing,
      requests,
      checkouts,
    );
    return {
      ...requestWriteRegistry(requests),
      ...programs.registry,
      "fixture.seed": function seedProgramFixture(_input, tx) {
        const project = order.create("user", "/checkout", undefined, tx);
        const other = order.create("user", "/other", undefined, tx);
        for (const [id, path] of [[project, "/kept"], [other, "/retired"]]) {
          seedPrograms.paths.replace({ scope: { kind: "project", id } }, [
            { field: "shared", path, op: "add" },
          ], tx);
        }
        checkouts.save(
          [],
          undefined,
          [{
            repository: "/checkout",
            remote: "remote",
            owner: "owner",
            firstSeen: 1,
            readAt: 1,
          }],
          undefined,
          undefined,
          tx,
        );
        const holder = signing.installation(tx);
        signing.setAcceptsPeers(true, tx);
        signing.addPeer("localhost:12345", tx);
        signing.seePeer("peer-id", "Peer", "localhost:12345", tx);
        signing.putSource({
          id: "agent",
          kind: "agent-socket",
          path: "/socket",
          label: "Agent",
        }, tx);
        signing.setVolunteer(
          {
            fingerprint: "fp",
            publicKey: new Uint8Array([1, 2, 3]),
            label: "Test",
            sourceID: "agent",
          },
          true,
          tx,
        );
        signing.setPolicy({ kind: "project", id: project }, {
          holderID: holder,
          fingerprint: "fp",
          allowed: [{ holderID: holder, fingerprint: "fp" }],
        }, tx);
        return { project, other, holder };
      },
      "fixture.policy": function seedProgramPolicies({ id, holder }, tx) {
        signing.setPolicy({ kind: "program", id }, {
          holderID: holder,
          fingerprint: "fp",
          allowed: [{ holderID: holder, fingerprint: "fp" }],
        }, tx);
        seedPrograms.policies.setExecution({ kind: "program", id }, {
          mode: "host",
        }, tx);
        return undefined;
      },
      "fixture.paths": function seedProgramPaths({ target, values }, tx) {
        seedPrograms.paths.replace(target, values, tx);
        return undefined;
      },
      "fixture.rank": function joinRankAndPrograms(input, tx) {
        const execution: ProjectOrderChanges["execution"] = [];
        const ranked = new ProjectOrderStore(
          db,
          function mergeExecution(_user, retired, survivor, scope) {
            const conflict = programs.mergeExecution(retired, survivor, scope);
            if (conflict) execution.push({ retired, survivor, ...conflict });
          },
        );
        writeProjectOrderAdmission(ranked, tx, input);
        return {
          programChanges: programs.reconcileRank(ranked, input, tx),
          execution,
          signing: [],
        };
      },
    };
  },
}, holdProgramAcks());
