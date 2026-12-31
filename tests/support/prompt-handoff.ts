// SPDX-License-Identifier: LGPL-3.0-only
import {
  OtkDb,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import type {
  ContentSession,
  LedgerState,
  OperationContext,
  PromptBlocked,
  PromptInput,
  PromptReceipt,
} from "@otk/protocol";
import type { Call } from "@otk/contract";
import { InstanceRegistry } from "../../core/instances.ts";
import { OwnershipMap } from "../../core/index/ownership.ts";
import { IndexStore } from "../../core/index/store.ts";
import { RpcRegistry } from "../../core/ws/registry.ts";
import { PromptLedger } from "../../core/features/prompt-ledger/ledger.ts";
import { hostedPromptCall } from "../../core/reports/host.ts";
import { hostedFailure } from "../../core/reports/contract-failure.ts";
import type { RequestCoordinator } from "../../core/requests/coordinator.ts";
import { stub } from "../unit/core/rpc_test.ts";
import { bounded, resources, tempDir } from "./resources.ts";

/** The application fixture accepts neutral ports; adapter tests own native I/O. */
export async function promptHandoffFixture(options: {
  id: string;
  messageID: string;
  send(
    input: PromptInput,
    call: Call,
  ): Promise<PromptReceipt | PromptBlocked | void>;
  readSession(signal?: AbortSignal): Promise<ContentSession>;
  close(): Promise<void>;
}) {
  const diagnostics: unknown[] = [], logged = Promise.withResolvers<void>();
  function call(operation: OperationContext): Call {
    return {
      signal: operation.signal,
      operation: {
        intent: operation.key.key,
        origin: operation.key.origin,
        beforeEffect: () => operation.beforeEffect(),
        checkpoint: () => Promise.resolve(),
        progress: ({ text }) => {
          if (text === "prompt-attempted") {
            operation.progress({ phase: "running", code: text });
          }
        },
        wait: ({ until }) => until,
      },
    };
  }
  const native = stub({
    prompt: {
      delivery: {
        queue: "native",
        steer: true,
        recall: "native-pending",
        interruptScope: "session-and-attached-work",
        commandIdentity: false,
        shellPrompt: false,
      },
      fencedPreflight: true,
      async prompt(input, operation) {
        if (!operation) throw new Error("The fixture requires an operation");
        try {
          return await options.send(
            input,
            hostedPromptCall(call(operation), operation),
          );
        } catch (error) {
          throw hostedFailure(error);
        }
      },
      abort: () => Promise.resolve(),
    },
  });
  native.core.getSession = (_id, signal) => options.readSession(signal);
  const db = new OtkDb(await tempDir("prompt-handoff-"), [
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(native, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  rpc.bindSessions(instances, ownership);
  const ledger = new PromptLedger(rpc, index, (error) => {
    diagnostics.push(error);
    logged.resolve();
  });
  const store = new PromptLedgerStore<LedgerState>(db);
  const settled = Promise.withResolvers<void>();
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _principal: string,
      _id: string,
      _signal: AbortSignal,
      run: (wait: <T>(ready: Promise<T>) => Promise<T>) => Promise<void>,
    ) => run((ready) => ready).finally(() => settled.resolve()),
  } as unknown as RequestCoordinator;
  resources().defer("handoff composition", async () => {
    ledger.close();
    await options.close();
    await db.close();
  });
  index.upsert({
    id: options.id,
    directory: "/repo",
    projectID: "project",
    title: "test",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    activityAuthority: "current",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  return {
    diagnostics,
    logged: () => bounded("slow handoff diagnostic", logged.promise),
    ledger,
    store,
    async send(
      selection: Pick<
        PromptInput,
        "agent" | "model" | "variant" | "selectionEdits"
      > = {},
    ) {
      await rpc.prepare("session.outbox.enqueue", {
        sessionID: options.id,
        messageID: options.messageID,
        mode: "normal",
        intent: "queue",
        parts: [{
          kind: "text",
          text: "private prompt, never diagnostic content",
        }],
        ...selection,
      }).run();
      ledger.start(lane, "local");
    },
    settled: () => bounded("ledger handoff settlement", settled.promise),
  };
}
