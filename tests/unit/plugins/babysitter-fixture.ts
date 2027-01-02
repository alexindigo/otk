// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { join } from "@std/path";
import { parseJson } from "@otk/json";
import {
  type IndexMetadata,
  type LedgerState,
  type PromptInput,
} from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  pluginPolicyMigrations,
  pluginStorageMigrations,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  promptLedgerMigrations,
  PromptLedgerStore,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { PluginFeature } from "../../../core/plugins/feature.ts";
import type { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import type { BabysitRecord } from "../../../plugins/session-babysitter/logic.js";
import { stub } from "../core/rpc_test.ts";
import { tempDir } from "../../support/resources.ts";

export const parentID = "tstv1-parent", childID = "tstv1-child";
export function metadata(fields: Partial<IndexMetadata> = {}): IndexMetadata {
  return {
    id: parentID,
    directory: "/authoritative",
    projectID: "p",
    title: "Test",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    activityAuthority: "current",
    activity: {
      terminal: 10,
      outcome: "succeeded",
      terminalOrigin: "historical",
      completion: { pending: [], confirmed: 10 },
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...fields,
  };
}
export async function until(
  read: () => boolean,
  evidence: () => unknown,
): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(read(), JSON.stringify(evidence()));
}

/** Real DB, entity owner, ledger and sandboxed built-in Worker. Only native I/O
 * and the coordinator's already-tested execution lane are supplied as ports. */
export async function babysitterFixture(options: {
  root?: string;
  initial?: IndexMetadata[];
  startLedger?: boolean;
} = {}) {
  const root = options.root ?? await tempDir("babysitter-");
  const statePath = join(root, "state");
  const db = new OtkDb(join(root, "db"), [
    pluginPolicyMigrations,
    pluginStorageMigrations,
    promptLedgerMigrations,
    sessionOwnersMigrations,
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 1000, backgroundCheckpoint: false });
  let now = Date.now(), closed = false, started = false;
  const posted: PromptInput[] = [], errors: string[] = [];
  const index = new IndexStore();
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
      async prompt(input, operation) {
        assert(operation);
        await operation.beforeEffect();
        await operation.beforePrompt?.();
        operation.progress({ phase: "running", code: "prompt-attempted" });
        posted.push(input);
        return { messageID: input.messageID!, state: "queued" };
      },
      abort: () => Promise.resolve(),
    },
  });
  Object.assign(native.core, { supportsSettlement: true });
  native.core.getSession = (id) =>
    Promise.resolve({
      id,
      directory: "/authoritative",
      projectID: "p",
      title: "Test",
      archived: false,
      time: { created: 1, updated: 1 },
      selection: {
        agent: "plan",
        model: { provider: "p", model: "m" },
        variant: "high",
      },
    });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(ownership, "host");
  const inbox = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    index,
    "local",
    () => Promise.resolve([]),
  );
  for (const entry of options.initial ?? [metadata()]) {
    index.upsertMetadata(entry);
  }
  const rpc = new RpcRegistry(
    native,
    db,
    undefined,
    (id) => index.getMetadata(id),
  );
  rpc.bindSessions(instances, ownership);
  const ledger = new PromptLedger(
    rpc,
    index,
    (error) => errors.push(String(error)),
  );
  const feature = new PluginFeature({
    statePath,
    rpc,
    index,
    inbox,
    ledger,
    now: () => now,
    diagnostic: (error) => errors.push(String(error)),
  });
  const store = new PromptLedgerStore<LedgerState>(db);
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _principal: string,
      _id: string,
      _signal: AbortSignal,
      run: (wait: <T>(ready: Promise<T>) => Promise<T>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  function record(source: "builtin" | "user" = "builtin") {
    const raw = feature.storage.scope(`otk-plugin:${source}:session-babysitter`)
      .get(
        `session:${parentID}:record`,
      );
    return raw === undefined ? undefined : parseJson<{
      value: BabysitRecord;
      revision: number;
    }>(raw);
  }
  function evidence() {
    return {
      errors,
      diagnostics: feature.host.diagnostics,
      catalog: feature.snapshotCatalog(),
      record: record(),
      effect: feature.policy.latestEffect(
        "builtin",
        "session-babysitter",
        parentID,
      ),
      rows: store.live(parentID),
      metadata: index.getMetadata(parentID),
    };
  }
  async function ready() {
    await until(
      () =>
        feature.host.statuses().some((row) =>
          row.pluginId === "session-babysitter" && row.status === "ready"
        ),
      evidence,
    );
    await feature.bridge.idle();
  }
  function startLedger() {
    if (started) return;
    started = true;
    ledger.start(lane, "local");
  }
  async function close() {
    if (closed) return;
    closed = true;
    await feature.close();
    ledger.close();
    inbox.close();
    await db.close();
  }
  try {
    await feature.start();
    await ready();
    if (options.startLedger !== false) startLedger();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    root,
    statePath,
    db,
    index,
    inbox,
    rpc,
    ledger,
    feature,
    store,
    posted,
    errors,
    native,
    record,
    evidence,
    ready,
    startLedger,
    close,
    clock(time: number) {
      now = time;
    },
    async toggle(on: boolean, source: "builtin" | "user" = "builtin") {
      const result = await rpc.dispatch("plugins.control.set", {
        source,
        pluginId: "session-babysitter",
        controlId: "babysit",
        sessionID: parentID,
        on,
      });
      await feature.bridge.idle();
      return result;
    },
    async put(entry: IndexMetadata) {
      index.upsertMetadata(entry);
      await feature.bridge.idle();
    },
    async stop(
      terminal: number,
      outcome: "succeeded" | "interrupted" | "failed" | undefined = "succeeded",
      extra: NonNullable<IndexMetadata["activity"]> = {},
    ) {
      now += 100;
      index.upsertMetadata(metadata({
        activity: {
          terminal,
          ...(outcome ? { outcome } : {}),
          terminalOrigin: "live",
          completion: { pending: [], confirmed: terminal },
          ...extra,
        },
      }));
      await feature.bridge.idle();
    },
    async delivered(terminal: number) {
      await until(
        () =>
          record()?.value.ping?.terminal === terminal &&
          posted.some((input) =>
            store.get(parentID, input.messageID!)?.state.phase === "accepted"
          ),
        evidence,
      );
      await feature.bridge.idle();
      return feature.policy.effect(
        "builtin",
        "session-babysitter",
        parentID,
        `babysit:${terminal}`,
      )!;
    },
    async runPrompt() {
      const input = posted.at(-1);
      assert(input);
      const entry = index.getMetadata(parentID)!;
      index.upsertMetadata({
        ...entry,
        activity: {
          ...entry.activity,
          work: { keys: ["agent-run"], fresh: true },
          completion: undefined,
        },
      });
      ledger.content(parentID, {
        op: "message.upsert",
        message: {
          id: input.messageID!,
          sessionID: parentID,
          role: "user",
          parts: [],
          time: { created: now },
        },
      });
      await feature.bridge.idle();
    },
    async [Symbol.asyncDispose]() {
      await close();
    },
  };
}
