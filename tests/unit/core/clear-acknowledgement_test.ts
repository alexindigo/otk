// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { awaitAcknowledged, createInbox } from "@otk/client";
import { DatabaseSync } from "node:sqlite";
import type {
  DigestPort,
  Harness,
  SessionIdentityPriority,
} from "@otk/harness";
import {
  DigestNativeDb,
  registration as v1Registration,
} from "@otk/harness-opencode-v1";
import { registration, V2NativeDb } from "@otk/harness-opencode-v2-server";
import {
  hostedFixture,
  hostedRegistration,
} from "../../support/hosted-registration.ts";
import {
  entityKey,
  type IndexMetadata,
  latestTerminal,
  type RequestEvent,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Requests,
  requestsMigrations,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type { SessionFact, SessionID } from "@otk/contract";
import { readerDeliveryPatch } from "../../../core/digest/provider-reader.ts";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import { sessionFactToMetadata } from "../../../core/reports/bridge.ts";
import {
  acknowledgementValidationIDs,
  InboxFeature,
} from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { startInstance } from "../../../core/service.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg, fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";
import { bounded, test } from "../../support/resources.ts";
import { testPublication } from "../../support/transcript-publication.ts";

const root = "tstv1-main";
const task = taskEntityID("session", root);
const success = "tstv1-success";
const failure = "tstv1-failure";
const working = "tstv1-running";
const waiting = "tstv1-waiting";
const nested = "tstv1-nested";

function row(
  id: string,
  { parentID, directory = "/p", activity }: Partial<IndexMetadata> = {},
): IndexMetadata {
  return {
    id,
    directory,
    parentID,
    projectID: "p",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 20,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activity,
  };
}

function open(
  directory: string,
  rows: IndexMetadata[],
  beforeIdentities: () => Promise<void> | void = () => {},
  identity: string | (() => string) = "alice",
) {
  const db = new OtkDb(directory, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const seen = new Seen(db);
  const tasks = new Tasks(db);
  const clock = new ManualClock();
  const index = new IndexStore();
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks,
      seen,
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    index,
    identity,
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    clock,
  );
  const rpc = new RpcRegistry({
    core: {
      identities: async (ids: readonly string[]) => {
        await beforeIdentities();
        return rows.filter(({ id }) => ids.includes(id));
      },
    },
  } as unknown as Harness, db);
  feature.register(rpc);
  const owners = new SessionOwners(db);
  rpc.sessionAdmission = new OwnershipMap(owners, () => {}).scope({
    instanceID: "host",
    generation: 1,
    active: () => true,
  });
  feature.approvalAttention(
    (_id, keys) => keys,
    () => () => {},
    () => [],
  );
  index.projectAuthority("current");
  index.reset(rows);
  return {
    rpc,
    seen,
    tasks,
    index,
    clock,
    baseline: () => feature.baseline(),
    helpers: () => feature.states.get(entityKey("task", task))?.helpers,
    feature,
    owners,
    coordinator: () =>
      new RequestCoordinator({
        registry: rpc,
        receipts: new Requests(db),
        policy: cfg().requests,
      }),
    state: (id: string) => feature.states.get(entityKey("session", id)),
    async close() {
      feature.close();
      await db.close();
    },
  };
}

const run = (terminal: number) => ({ terminal, outcome: "succeeded" as const });
const deliveredFailure = row(failure, {
  parentID: root,
  activity: {
    terminal: 22,
    outcome: "failed",
    delivered: { parentID: root, receipt: "error", terminal: 22 },
  },
});

test("acknowledgement validation only probes unowned or unindexed identities", () => {
  const entries = ["deleted", "owned", "legacy", "no-directory", "unknown"];
  const metadata = new Map<
    string,
    Pick<IndexMetadata, "deleted" | "directory" | "owner">
  >([
    ["deleted", { deleted: { at: 1, how: "provider" }, directory: "/p" }],
    ["owned", { owner: "host", directory: "/p" }],
    ["legacy", { directory: "/p" }],
    ["no-directory", { owner: "host", directory: "" }],
  ]);
  assertEquals(
    acknowledgementValidationIDs(
      entries.map((sessionID) => ({ sessionID })),
      (id) => metadata.get(id),
    ),
    ["legacy", "no-directory", "unknown"],
  );
});

for (const owner of ["offline-container", "attaching-container"]) {
  test(`Clear acknowledges 12 indexed helpers without consulting ${owner}`, async () => {
    let identities = 0;
    const rows = [
      { ...row(root), owner },
      ...Array.from({ length: 12 }, (_, i) => ({
        ...row(`tstv1-bulk-${i}`, { parentID: root, activity: run(20 + i) }),
        owner,
      })),
    ];
    const f = open(await fixture(), rows, () => {
      identities++;
      throw new Error("Unavailable native identity must not be consulted");
    });
    try {
      const result = await f.rpc.dispatch("sessions.acknowledge", {
        scope: "helpers",
        task,
      }) as { sessions: { sessionID: string; terminal: number }[] };
      assertEquals(result.sessions.length, 12);
      assertEquals(identities, 0);
      assertEquals(f.helpers()?.ids, []);
      for (const entry of result.sessions) {
        assertEquals(
          f.seen.tokens().find((token) => token.session === entry.sessionID)
            ?.time,
          entry.terminal,
        );
      }
      await f.rpc.dispatch("sessions.acknowledge", {
        scope: "subtree",
        sessionID: root,
      });
      assertEquals(identities, 0);
      await assertRejects(
        () =>
          f.rpc.dispatch("sessions.acknowledge", {
            scope: "subtree",
            sessionID: "tstv1-missing",
          }),
        Error,
        "Unavailable native identity",
      );
      assertEquals(identities, 1);
    } finally {
      await f.close();
    }
  });
}

test("a vanished legacy helper does not block local Clear but a missing root rejects", async () => {
  const rows = [row(root), row(success, { parentID: root, activity: run(20) })];
  let identities = 0;
  const f = open(await fixture(), rows, () => {
    identities++;
    rows.splice(1);
  });
  try {
    assertEquals(
      await f.rpc.dispatch("sessions.acknowledge", {
        scope: "helpers",
        task,
      }),
      { sessions: [{ sessionID: success, terminal: 20 }] },
    );
    assertEquals(identities, 1);
    assertEquals(f.helpers()?.ids, []);
    assertEquals(
      f.seen.tokens().find((token) => token.session === success)?.time,
      20,
    );
    await assertRejects(
      () =>
        f.rpc.dispatch("sessions.acknowledge", {
          scope: "subtree",
          sessionID: "tstv1-missing",
        }),
      Error,
      "That session is no longer available.",
    );
  } finally {
    await f.close();
  }
});

test("registry directory validation preserves user and background admission", async () => {
  const f = open(await fixture(), [row(root)]);
  const priorities: (SessionIdentityPriority | undefined)[] = [];
  const registry = new RpcRegistry({
    core: {
      identities: (
        _ids: readonly string[],
        _signal?: AbortSignal,
        priority?: SessionIdentityPriority,
      ) => {
        priorities.push(priority);
        return Promise.resolve([row(root)]);
      },
    },
  } as unknown as Harness, f.seen.db);
  registry.register("sessions.finishes", {
    params: () => undefined,
    handler: async (ctx) => {
      await ctx.sessionDirectories([root]);
      await ctx.sessionDirectory(root);
      return {};
    },
  });
  try {
    for (const admission of ["interactive", "background"] as const) {
      await registry.prepare("sessions.finishes", {}).run({
        admission,
        key: { clientID: "client", key: "effect", window: "window" },
        signal: new AbortController().signal,
        progress() {},
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
        local() {
          throw new Error("Unexpected local write");
        },
      });
    }
    assertEquals(priorities, ["user", "user", "background", "background"]);
  } finally {
    await f.close();
  }
});

test("a delivered helper failure stays quiet across an Inbox restart and owner change", async () => {
  const directory = await fixture();
  const historical = {
    terminal: 22,
    runID: "run-a",
    outcome: "failed",
    terminalOrigin: "historical",
  } as const;
  const child = row(failure, { parentID: root, activity: historical });
  const before = open(directory, [row(root)]);
  try {
    before.index.upsert({
      ...child,
      owner: "previous-container",
      activity: {
        ...historical,
        delivered: {
          parentID: root,
          terminal: historical.terminal,
          runID: historical.runID,
          receipt: "parent-result",
        },
      },
    });
    assertEquals(before.state(failure)?.counts.unseen, 0);
  } finally {
    await before.close();
  }

  const after = open(directory, [row(root), {
    ...child,
    owner: "replacement-container",
  }]);
  try {
    assertEquals(after.state(failure)?.counts.unseen, 0);
    assertEquals(after.state(failure)?.state, "none");
    assertEquals(after.state(failure)?.outcome, "failed");
    assertEquals(after.seen.tokens(), []);

    after.index.upsert({
      ...child,
      owner: "replacement-container",
      activity: { ...historical, terminal: 23, runID: "run-b" },
    });
    assertEquals(after.state(failure)?.counts.unseen, 1);
    assertEquals(after.state(failure)?.state, "blocked");
  } finally {
    await after.close();
  }
});

test("a withdrawn delivery needs attention again, an omitted one does not", async () => {
  const directory = await fixture();
  const parentID = root as SessionID, id = failure as SessionID;
  const receipt = {
    parentID,
    terminal: 22,
    runID: "run-a",
    receipt: "parent-result",
  };
  const fact: SessionFact = {
    id,
    parentID,
    workspace: { kind: "directory", path: "/p" },
    title: failure,
    created: 1,
    updated: 20,
    activity: {
      session: id,
      state: "ended",
      terminal: {
        terminal: 22,
        runID: "run-a",
        outcome: "failed",
        origin: "historical",
      },
    },
  };
  function connect(target: ReturnType<typeof open>, instanceID: string) {
    const digest = new InstanceDigest(
      { id: instanceID, digestStatePath: "unused" },
      { provider: "test", managedReader: true, policy: cfg().digest },
      () => {},
    );
    digest.bindIndex(target.index.scoped(
      new OwnershipMap(target.owners, () => {}).scope({
        instanceID,
        generation: 1,
        active: () => true,
      }),
    ));
    return (facts: SessionFact[]) => {
      const rows = facts.map(sessionFactToMetadata);
      for (const entry of rows) delete entry.activity?.delivered;
      digest.bridge.options.metadata!(rows, true, readerDeliveryPatch(facts));
    };
  }
  const withdrawal: SessionFact = {
    id,
    activity: { session: id, state: "idle", withdrawn: ["delivered"] },
  };

  const before = open(directory, [row(root)]);
  try {
    const publish = connect(before, "host");
    publish([{ ...fact, activity: { ...fact.activity!, delivered: receipt } }]);
    assertEquals(before.state(failure)?.counts.unseen, 0);
    publish([fact]);
    assertEquals(before.state(failure)?.counts.unseen, 0);
    connect(before, "other")([withdrawal]);
    assertEquals(before.state(failure)?.counts.unseen, 0);
  } finally {
    await before.close();
  }

  const child = row(failure, {
    parentID: root,
    activity: {
      terminal: 22,
      runID: "run-a",
      outcome: "failed",
      terminalOrigin: "historical",
    },
  });
  const replaced = open(directory, [row(root), child]);
  try {
    assertEquals(replaced.state(failure)?.counts.unseen, 0);
    connect(replaced, "host")([withdrawal]);
    assertEquals(replaced.state(failure)?.counts.unseen, 1);
    assertEquals(replaced.state(failure)?.state, "blocked");
  } finally {
    await replaced.close();
  }

  const restarted = open(directory, [row(root), child]);
  try {
    assertEquals(restarted.state(failure)?.counts.unseen, 1);
    const publish = connect(restarted, "host");
    publish([
      withdrawal,
      { ...fact, activity: { ...fact.activity!, delivered: receipt } },
    ]);
    assertEquals(restarted.state(failure)?.counts.unseen, 0);
  } finally {
    await restarted.close();
  }

  const coldWithdrawn = open(directory, [row(root)]);
  try {
    const publish = connect(coldWithdrawn, "host");
    publish([withdrawal]);
    publish([fact]);
    assertEquals(coldWithdrawn.state(failure)?.counts.unseen, 1);
    assertEquals(coldWithdrawn.state(failure)?.state, "blocked");
  } finally {
    await coldWithdrawn.close();
  }
});
for (
  const scenario of [
    "nested seen",
    "helpers",
    "subtree",
    "Discovered seen",
  ] as const
) {
  test(`acknowledgement receipt clears ${scenario} before any bulk Inbox patch`, async () => {
    const discovered = scenario === "Discovered seen";
    const rows = discovered ? [row(nested, { activity: run(20) })] : [
      row(root),
      row(success, { parentID: root }),
      row(nested, { parentID: success, activity: run(20) }),
    ];
    const f = open(await fixture(), rows);
    const taskID = discovered
      ? taskEntityID("discovered", "/p")
      : taskEntityID("task", f.tasks.create("/p", "Task", [root]).id);
    let coordinator = f.coordinator();
    const view = { epoch: 1, directory: "/p", crumbs: [], rows: [] };
    const source = f.feature.open(
      () => view,
      "receipt-view",
      () => new Set(rows.map(({ id }) => id)),
    );
    const replica = createInbox({
      call: () => Promise.reject(new Error("Unexpected RPC")),
    });
    const abort = new AbortController();
    try {
      const snapshot = await source.snapshot?.();
      assert(snapshot?.t === "inbox.snapshot");
      replica.receive(snapshot);
      const sessionKey = entityKey("session", nested);
      const aggregateKeys = [
        entityKey("task", taskID),
        entityKey("checkout", "/p"),
        entityKey("project", "/p"),
        entityKey("global", "global"),
      ];
      for (const key of [sessionKey, ...aggregateKeys]) {
        assertEquals(replica.entities.get(key)?.counts.unseen, 1, key);
      }
      const parents = discovered ? [] : [success, root];
      for (const id of parents) {
        assertEquals(
          replica.entities.get(entityKey("session", id))?.evidence?.descendants
            .unseen,
          1,
          id,
        );
      }
      let settled = false;
      const acknowledged = awaitAcknowledged(replica.entities, {
        sessions: [{ sessionID: nested, terminal: 20 }],
      }, abort.signal);
      void acknowledged.then(() => settled = true, () => {});
      await Promise.resolve();
      assertEquals(settled, false);

      const events: RequestEvent[] = [];
      const recipient = {
        lease: { id: "receipt", signal: abort.signal, defer() {} },
        send: (event: RequestEvent) => events.push(event),
      };
      await coordinator.start();
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      const operation = scenario === "helpers"
        ? {
          method: "sessions.acknowledge",
          params: { scope: "helpers", task: taskID },
        } as const
        : scenario === "subtree"
        ? {
          method: "sessions.acknowledge",
          params: { scope: "subtree", sessionID: success },
        } as const
        : {
          method: "sessions.seen",
          params: { sessionID: nested, terminal: 20 },
        } as const;
      await coordinator.accept("alice", {
        t: "request",
        ref,
        ...operation,
      }, recipient);
      await coordinator.idle();
      const result = events.at(-1);
      assert(
        result?.t === "request.result" && result.outcome.ok,
        JSON.stringify(result),
      );
      const projection = result.outcome.taskProjection;
      assert(
        projection,
        "successful acknowledgement must carry the immediate projection",
      );
      assert(projection.inbox.entityRevision > (snapshot.entityRevision ?? -1));
      assertEquals(projection.inbox.tasks, []);
      assertEquals(projection.index.families, []);
      // Deliver the result alone: no source listener feeds a bulk patch to the replica.
      assert(replica.taskProjection(projection.inbox));
      await Promise.resolve();
      assertEquals(settled, true);
      await acknowledged;
      for (const key of [sessionKey, ...aggregateKeys]) {
        assertEquals(replica.entities.get(key)?.counts.unseen, 0, key);
        assertEquals(replica.entities.get(key)?.state, "none", key);
      }
      for (const id of parents) {
        assertEquals(
          replica.entities.get(entityKey("session", id))?.evidence?.descendants
            .unseen,
          0,
          id,
        );
      }
      // A same-generation baseline cut before the acknowledgement cannot repaint it.
      replica.receive(snapshot);
      assertEquals(replica.entities.get(sessionKey)?.counts.unseen, 0);

      await coordinator.stop();
      coordinator = f.coordinator();
      await coordinator.start();
      events.length = 0;
      await coordinator.accept("alice", {
        t: "request.resume",
        items: [{ ref: { ...ref, id: crypto.randomUUID() }, after: 0 }],
      }, recipient);
      await coordinator.idle();
      const replay = events.at(-1);
      assert(
        replay?.t === "request.result" && replay.outcome.ok,
        JSON.stringify(replay),
      );
      assertEquals(replay.outcome.taskProjection, projection);
    } finally {
      abort.abort();
      await coordinator.stop();
      source.close?.();
      replica.stop();
      await f.close();
    }
  });
}

test("approval policy changes reproject only sessions with pending asks", async () => {
  const pending = row(waiting, {
    activity: { permissions: { keys: ["ask"], fresh: true } },
  });
  pending.attention.permissions = 1;
  const app = open(await fixture(), [row(root), pending]);
  try {
    let notify = () => {};
    let automatic = true;
    app.feature.approvalAttention(
      (_id, keys) => automatic ? [] : keys,
      (changed) => {
        notify = changed;
        return () => {};
      },
      () => [waiting],
    );
    const projected = new Set<string>();
    const session = app.feature.states.session.bind(app.feature.states);
    app.feature.states.session = (entry, ...args) => {
      projected.add(entry.id);
      return session(entry, ...args);
    };
    assertEquals(app.state(waiting)?.cause === "permission", false);
    automatic = false;
    notify();
    assertEquals([...projected], [waiting]);
    app.clock.runNext();
    assertEquals(app.state(waiting)?.cause, "permission");
  } finally {
    await app.close();
  }
});

test("session and bulk acknowledgements retain their captured user over a held validation", async () => {
  for (const method of ["sessions.seen", "sessions.acknowledge"] as const) {
    let user = "alice";
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const f = open(await fixture(), [row(root, { activity: run(20) })], () => {
      started.resolve();
      return finish.promise;
    }, () => user);
    try {
      const work = f.rpc.dispatch(
        method,
        method === "sessions.seen"
          ? { sessionID: root, terminal: 20 }
          : { scope: "subtree", sessionID: root },
      );
      await started.promise;
      user = "bob";
      finish.resolve();
      await work;
      assertEquals(
        f.seen.tokens().map(({ user, session, time }) => ({
          user,
          session,
          time,
        })),
        [{ user: "alice", session: root, time: 20 }],
      );
    } finally {
      await f.close();
    }
  }
});

test("restart retains an idle explicitly opened helper for keyed hydration", async () => {
  const path = await fixture();
  const first = open(path, [row(root), row(success, { parentID: root })]);
  let recorded: number | undefined;
  try {
    first.seen.setOpened("alice", success, true);
    first.seen.setOpened("bob", failure, true);
    recorded = first.seen.tokens().find(({ session }) => session === success)
      ?.openedAt;
    assertEquals(typeof recorded, "number");
    assertEquals(first.state(success)?.openedAt, recorded);
  } finally {
    await first.close();
  }
  const restarted = open(path, []);
  try {
    assertEquals(restarted.feature.retained(), [success]);
    assertEquals(restarted.feature.retainedTerminals(), []);
    restarted.index.reset([row(root), row(success, { parentID: root })]);
    assertEquals(restarted.state(success)?.openedAt, recorded);
  } finally {
    await restarted.close();
  }
});

test("persisted finish remains visible without demanding startup hydration", async function separatesFinishFromStartupDemand() {
  const path = await fixture();
  const first = open(path, [
    row(root),
    row(success, { parentID: root, activity: run(20) }),
    row(nested, { parentID: root, activity: run(21) }),
  ]);
  try {
    first.seen.setOpened("alice", nested, true);
  } finally {
    await first.close();
  }
  const restarted = open(path, []);
  try {
    assertEquals(restarted.feature.retained(), [nested]);
    assertEquals([...restarted.feature.retainedTerminals()].sort(), [
      nested,
      success,
    ]);
    assertEquals(restarted.feature.get().finishes, {
      [success]: 20,
      [nested]: 21,
    });
    assertEquals(restarted.index.getMetadata(success), undefined);
    restarted.index.upsertMetadata(row(root));
    restarted.index.upsertMetadata(
      row(success, { parentID: root, activity: run(20) }),
    );
    assertEquals(restarted.state(success)?.counts.unseen, 1);
  } finally {
    await restarted.close();
  }
});

for (const pin of ["1.19.3", "2.2.6"]) {
  test(`terminal-only history follows native readiness on OpenCode ${pin}`, async function publishesRetainedFinishAfterReadiness() {
    const v1 = pin === "1.19.3";
    const prefix = v1 ? "opcv1-" : "opcv2-";
    const opened = row(prefix + "ses_opened", { activity: run(21) });
    const history = row(prefix + "ses_history", {
      parentID: opened.id,
      activity: run(20),
    });
    const prompt = row(prefix + "ses_prompt", { activity: run(22) });
    const path = await fixture();
    const first = open(path, [opened, history, prompt]);
    try {
      first.seen.setOpened("alice", opened.id, true);
    } finally {
      await first.close();
    }

    const f = open(path, []);
    const phases: string[] = [];
    const queried: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<string>();
    const rows = [history, opened, prompt];
    const readerInitialListeners = new Set<() => void>();
    let readerActive = false;
    const digest: DigestPort & {
      managedReader?: boolean;
      readerStatus?(ready: boolean): void;
      observeReaderInitialComplete?(listener: () => void): () => void;
    } = {
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      projects: () => Promise.resolve({ projects: [], hints: [] }),
      catalog: () => Promise.reject(new Error("Unexpected population read")),
      hydrate(ids) {
        queried.push(...ids);
        const admission = ownership.scope(instance.publication());
        for (const entry of rows) {
          if (ids.includes(entry.id) && admission.claim(entry.id)) {
            f.index.upsertMetadata(entry);
          }
        }
        return Promise.resolve();
      },
      managedReader: true,
      observeReaderInitialComplete(listener: () => void) {
        readerInitialListeners.add(listener);
        return () => {
          readerInitialListeners.delete(listener);
        };
      },
      readerStatus(ready: boolean) {
        readerActive = ready;
        if (!ready) return;
        void (async () => {
          entered.resolve();
          await release.promise;
          if (!readerActive) return;
          const admission = ownership.scope(instance.publication());
          if (admission.claim(history.id)) {
            f.index.upsertMetadata({
              ...history,
              activity: { ...run(20), terminalOrigin: "historical" },
            });
          }
          if (history.parentID) delivery.resolve(history.parentID);
          for (const listener of [...readerInitialListeners]) listener();
        })();
      },
      read: (async function read(kind: string, input: unknown) {
        if (kind === "supervision.terminals") {
          if ((input as { after: string }).after) return [];
          entered.resolve();
          await release.promise;
          return [{
            ...history,
            activity: { ...run(20), terminalOrigin: "historical" },
          }];
        }
        if (kind === "supervision.deliveries") {
          delivery.resolve((input as { parentID: string }).parentID);
          return { updates: [] };
        }
        if (
          kind === "activity.status" || kind === "activity.permissions" ||
          kind === "catalog.questions" || kind === "supervision.delivered"
        ) return [];
        throw new Error(`Unexpected read ${kind}`);
      }) as DigestPort["read"],
      detail: () => Promise.reject(new Error("Unexpected usage read")),
      transcriptMetadata: () =>
        Promise.reject(new Error("Unexpected body read")),
      observe() {},
      scope() {},
      release() {},
      deleted: () => Promise.resolve(),
      deleteIntent: () => Promise.resolve(),
    };
    function servePin(request: Request): Response {
      const route = new URL(request.url).pathname;
      if (route === "/global/health" || route === "/api/info") {
        return Response.json({ healthy: true, version: pin, pid: 42 });
      }
      if (v1 && route === "/experimental/session") return Response.json([]);
      if (v1 && route === "/session/status") return Response.json({});
      if (v1 && (route === "/permission" || route === "/question")) {
        return Response.json([]);
      }
      if (v1 && route.startsWith("/session/")) {
        const rawID = route.slice("/session/".length);
        const entry = rows.find(({ id }) => id === prefix + rawID);
        if (entry) {
          queried.push(entry.id);
          return Response.json({
            id: rawID,
            projectID: entry.projectID,
            directory: entry.directory,
            title: entry.title,
            time: { created: 1, updated: 21 },
          });
        }
      }
      if (route === "/api/session/active") return Response.json({ data: {} });
      if (route === "/api/debug/location") return Response.json([]);
      if (route === "/api/shell") return Response.json({ data: [] });
      if (!v1 && route.startsWith("/api/session/")) {
        const rawID = route.slice("/api/session/".length);
        const entry = rows.find(({ id }) => id === prefix + rawID);
        if (entry) {
          queried.push(entry.id);
          return Response.json({
            data: {
              id: rawID,
              projectID: entry.projectID,
              location: { directory: entry.directory },
              title: entry.title,
              outcome: "succeeded",
              time: { created: 1, updated: 21, idle: entry.activity?.terminal },
            },
          });
        }
      }
      if (route === "/global/event" || route === "/api/event") {
        const body = v1
          ? { payload: { type: "server.connected", properties: {} } }
          : { type: "server.connected", data: {} };
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                `data: ${JSON.stringify(body)}\n\n`,
              ));
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* already retired */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    }
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      servePin,
    );
    const settings = cfg();
    const serviceFile = path + "/service.json";
    settings.harness.url = `http://127.0.0.1:${server.addr.port}`;
    settings.harness.db = path + "/native.db";
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: settings.harness.url,
        version: pin,
        pid: 42,
      }),
    );
    const publication = testPublication(settings.messages);
    const adapter = v1
      ? hostedRegistration(
        v1Registration(settings, fetch),
        settings.messages,
        publication,
        undefined,
        digest,
      )
      : hostedFixture(
        registration,
        {
          serviceFile,
          harness: settings.harness,
          messages: settings.messages,
        },
        { digest },
        publication,
        undefined,
        () => {},
        fetch,
      );
    const instance = InstanceRegistry.standalone(adapter).default;
    const ownership = new OwnershipMap(f.owners, () => {});
    f.index.bindProjectOwners(ownership, instance.descriptor.id);
    const transport = {
      broadcast(frame: ServerFrame) {
        if (frame.t === "bootstrap.complete") complete.resolve();
      },
      transcriptInvalidated() {},
      content() {},
      publishHarness() {},
      connection() {},
    };
    const promptDemand = {
      listen: () => () => {},
      retained: () => [prompt.id],
    };
    const view = () => ({ epoch: 1, directory: "/p", crumbs: [], rows: [] });
    const consumer = f.feature.open(
      view,
      "observer",
      () => new Set([history.id]),
    );
    try {
      await bounded(
        "adapter start",
        startInstance(
          instance,
          f.index,
          ownership,
          transport,
          [f.feature, promptDemand],
          true,
          undefined,
          undefined,
          undefined,
          function recordPhase(phase) {
            phases.push(phase);
          },
        ),
      );
      await bounded("held terminal inventory", entered.promise);
      assertEquals(phases, ["native-ready"]);
      assertEquals(queried, [opened.id, prompt.id]);
      assertEquals(f.index.getMetadata(history.id), undefined);
      const before = await consumer.snapshot?.();
      if (before?.t !== "inbox.snapshot") {
        throw new Error("Expected Inbox snapshot");
      }
      assertEquals(before.inbox.finishes[history.id], 20);
      release.resolve();
      await bounded("terminal history publication", complete.promise);
      assertEquals(phases, ["native-ready", "history-complete"]);
      assertEquals(f.index.getMetadata(history.id)?.activity?.terminal, 20);
      assertEquals(f.feature.keys(view()).includes(history.id), true);
      const after = await consumer.snapshot?.();
      if (after?.t !== "inbox.snapshot") {
        throw new Error("Expected Inbox snapshot");
      }
      assertEquals(
        after.inbox.entities?.[entityKey("session", history.id)]?.counts.unseen,
        1,
      );
      assertEquals(
        await bounded("helper delivery backfill", delivery.promise),
        opened.id,
      );
    } finally {
      release.resolve();
      consumer.close?.();
      await instance.stop();
      await server.shutdown();
      await f.close();
    }
  });
}

test("Clear learns ownership of a legacy indexed helper from native identity", async () => {
  const f = open(await fixture(), [
    row(root),
    row(success, {
      parentID: root,
      activity: run(20),
    }),
  ]);
  try {
    assertEquals(f.owners.get(success), undefined);
    assertEquals(
      await f.rpc.dispatch("sessions.acknowledge", { scope: "helpers", task }),
      {
        sessions: [{ sessionID: success, terminal: 20 }],
      },
    );
    assertEquals(f.owners.get(success), "host");
    assertEquals(f.owners.get(root), "host");
  } finally {
    await f.close();
  }
});

test("Clear retires acknowledged inbox entities from a mandatory-only lease", async () => {
  const f = open(await fixture(), [
    row(root),
    row(success, { parentID: root, activity: run(20) }),
    deliveredFailure,
  ]);
  const view = {
    epoch: 1,
    directory: "/p",
    selected: root,
    crumbs: [],
    rows: [],
  };
  const entries = new Set([root, success, failure]);
  const source = f.feature.open(() => view, "test-view", () => entries);
  const frames: ServerFrame[] = [];
  const off = source.listen((frame) => frames.push(frame));
  try {
    await f.rpc.dispatch("sessions.opened", {
      sessionID: failure,
      opened: true,
    });
    const snapshot = await source.snapshot?.();
    if (!snapshot || snapshot.t !== "inbox.snapshot") {
      throw new Error("Missing inbox snapshot");
    }
    assertEquals(
      snapshot.inbox.entities?.[entityKey("session", success)]?.state,
      "finished",
    );
    const pending = f.rpc.dispatch("sessions.acknowledge", {
      scope: "helpers",
      task,
    });
    // The index lease can retire the row before the batched inbox publication.
    const unwatch = f.seen.listen(({ session }) => {
      if (session !== success) return;
      entries.delete(session);
      source.entriesChanged?.([session]);
    });
    try {
      assertEquals(await pending, {
        sessions: [{ sessionID: success, terminal: 20 }],
      });
      assertEquals(f.helpers()?.ids, [failure]);
      assertEquals(
        frames.flatMap((frame) =>
          frame.t === "inbox.entities" ? (frame.remove ?? []) : []
        ).filter((key) => key === entityKey("session", success)),
        [entityKey("session", success)],
      );
    } finally {
      unwatch();
    }
  } finally {
    off();
    source.close?.();
    await f.close();
  }
});

test("pre-run-key acknowledgements survive the upgrade without covering a successor", async () => {
  const directory = await fixture();
  const legacy = new OtkDb(directory, [{
    ...seenMigrations,
    migrations: seenMigrations.migrations.filter(({ version }) => version < 4),
  }], { busyms: 5000 });
  try {
    // These are the exact columns written by the old Seen owner. The new
    // setOpened writer requires a column absent from the previous schema.
    legacy.connection.exec(
      `INSERT INTO session_seen(user,session,time,terminal,opened) VALUES
      ('alice','${failure}',0,20,0), ('alice','${success}',9,20,1),
      ('bob','${failure}',0,19,0), ('bob','${success}',0,20,0);`,
    );
  } finally {
    await legacy.close();
  }
  const historical = {
    ...run(20),
    terminalOrigin: "historical" as const,
    runID: "r1",
    legacyAcknowledgement: { terminal: 20, runID: "r1" },
  };
  const cleared = row(failure, {
    parentID: root,
    activity: {
      ...historical,
      outcome: "failed",
      delivered: { parentID: root, terminal: 18, receipt: "old", runID: "r0" },
    },
  });
  const retained = row(success, { parentID: root, activity: historical });
  const question = row("tstv1-genuine-question", { directory: "/questions" });
  const permission = row("tstv1-genuine-permission", {
    directory: "/permissions",
  });
  const uncovered = row("tstv1-uncovered", {
    directory: "/uncovered",
    activity: { ...run(25), outcome: "failed" },
  });
  question.attention.questions = 1;
  permission.attention.permissions = 1;
  question.activity = { inputs: { keys: ["question"], fresh: true } };
  permission.activity = { permissions: { keys: ["permission"], fresh: true } };
  const f = open(directory, [
    row(root),
    cleared,
    retained,
    question,
    permission,
    uncovered,
  ]);
  try {
    assertEquals(f.state(failure)?.state, "none");
    assertEquals(f.state(failure)?.outcome, "failed");
    assertEquals(f.state(success)?.evidence?.helper, "opened");
    assertEquals(f.helpers()?.counts, {
      needsYou: 0,
      running: 0,
      finished: 0,
      opened: 1,
    });
    f.clock.runNext(); // The genuine permission crosses the normal grace window.
    const { summaries } = (await f.baseline()).inbox;
    const summary = summaries?.["/p"];
    assertEquals([summary?.status, summary?.unseenCount], ["none", 0]);
    assertEquals(
      ["/questions", "/permissions", "/uncovered"].map((key) =>
        summaries?.[key]?.status
      ),
      ["blocked", "blocked", "blocked"],
    );
    assertEquals(f.seen.runTerminal("alice", failure, "r1"), 20);
    assertEquals(f.seen.runTerminal("bob", failure, "r1"), 0);
    assertEquals(f.seen.runTerminal("bob", success, "r1"), 20);
    assertEquals(f.seen.time("alice", failure), 0);
    assertEquals(f.seen.time("alice", success), 9);
    assertEquals(f.seen.openGeneration("alice", success), 0);
    const successor = { ...historical, runID: "r2" };
    f.index.upsert({
      ...cleared,
      activity: latestTerminal(historical, successor),
    });
    assertEquals(f.state(failure)?.counts.unseen, 1);
    // Even if later history now proves only R2, R1 spent this legacy token.
    f.index.upsert({
      ...cleared,
      activity: {
        ...successor,
        legacyAcknowledgement: { terminal: 20, runID: "r2" },
      },
    });
    assertEquals(f.state(failure)?.counts.unseen, 1);
  } finally {
    await f.close();
  }
  const noProof = { ...historical, legacyAcknowledgement: undefined };
  const restarted = open(directory, [
    row(root),
    { ...cleared, activity: noProof },
    retained,
  ]);
  try {
    assertEquals(restarted.state(failure)?.counts.unseen, 0);
    assertEquals(restarted.state(success)?.evidence?.helper, "opened");
  } finally {
    await restarted.close();
  }
});

test("scalar native history proves the exact run, not an equal-clock winner", async () => {
  const directory = await fixture();
  const file = `${directory}/native.sqlite`;
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT,worktree TEXT);
      CREATE TABLE session(id TEXT,parent_id TEXT,directory TEXT,project_id TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER);
      CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT);
      CREATE TABLE session_v2(id TEXT,project_id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER,time_idle INTEGER,idle_outcome TEXT);
      CREATE TABLE session_message(id TEXT,session_id TEXT,seq INTEGER,type TEXT,time_created INTEGER,data TEXT);
      INSERT INTO session VALUES('ses_v1',NULL,'/v1','v1','V1',1,20,NULL);
      INSERT INTO message VALUES('v1-older','ses_v1',8,'{"role":"assistant","time":{"completed":10}}'),
        ('v1-end','ses_v1',18,'{"role":"assistant","time":{"completed":20}}'),
        ('v1-tool','ses_v1',19,'{"role":"assistant","time":{"completed":20},"finish":"tool-calls"}');
      INSERT INTO session_v2 VALUES('ses_v2','v2','/v2','ses_v2_parent',1,20,20,'failed');
      INSERT INTO session_message VALUES('v2-older','ses_v2',1,'idle',10,'{"outcome":"succeeded"}'),
        ('v2-work','ses_v2',2,'assistant',19,'{}'),
        ('v2-end','ses_v2',3,'idle',20,'{"outcome":"failed"}');
    `);
    const nativeV1 = new DigestNativeDb(file);
    let nativeV2: V2NativeDb | undefined;
    try {
      const db = nativeV2 = new V2NativeDb(file);
      const current = () => [
        nativeV1.terminals("", 1)[0],
        db.terminals("", 1)[0],
      ];
      const unique = current();
      assertEquals(
        unique.map(({ activity }) => activity?.legacyAcknowledgement),
        [{ terminal: 20, runID: "v1-end" }, { terminal: 20, runID: "v2-end" }],
      );
      const v2 = unique[1];
      assertEquals(
        db.facts([v2.id])[0].legacyAcknowledgement,
        v2.activity?.legacyAcknowledgement,
      );
      assertEquals(
        db.lookup([v2.id])[0].activity?.legacyAcknowledgement,
        v2.activity?.legacyAcknowledgement,
      );
      const restored = open(await fixture(), []);
      try {
        for (const entry of unique) {
          restored.seen.acknowledge("alice", entry.id, 20);
          restored.index.upsert(entry);
          assertEquals(restored.state(entry.id)?.counts.unseen, 0);
        }
        const { inbox } = await restored.baseline();
        assertEquals(
          ["/v1", "/v2"].map((key) => inbox.summaries?.[key]?.unseenCount),
          [0, 0],
        );
      } finally {
        await restored.close();
      }
      writer.exec(`
        INSERT INTO message VALUES('v1-tie','ses_v1',20,'{"role":"assistant","error":{"name":"APIError"}}');
        INSERT INTO session_message VALUES('v2-tie-work','ses_v2',4,'assistant',20,'{}'),
          ('v2-tie','ses_v2',5,'idle',20,'{"outcome":"succeeded"}');
      `);
      const ambiguous = current();
      assertEquals(ambiguous.map(({ activity }) => activity?.runID), [
        "v1-tie",
        "v2-end",
      ]);
      assertEquals(
        ambiguous.map(({ activity }) => activity?.legacyAcknowledgement),
        [null, null],
      );
      // A matching visit clock without a terminal token is not a legacy clear.
      const f = open(directory, []);
      try {
        for (const entry of ambiguous) {
          f.seen.acknowledge("alice", entry.id, 20);
          f.index.upsert(entry);
          assertEquals(f.state(entry.id)?.counts.unseen, 1);
        }
        const miss = row("tstv1-visit-only", {
          activity: unique[0].activity,
        });
        new Seen(f.seen.db, () => 20).mark("alice", miss.id);
        f.index.upsert(miss);
        assertEquals(f.state(miss.id)?.counts.unseen, 1);
        const live = row("tstv1-live", {
          activity: latestTerminal(unique[0].activity, {
            ...unique[0].activity,
            terminalOrigin: "live",
          }),
        });
        f.seen.acknowledge("alice", live.id, 20);
        f.index.upsert(live);
        assertEquals(f.state(live.id)?.counts.unseen, 1);
      } finally {
        await f.close();
      }
    } finally {
      nativeV2?.close();
      nativeV1.close();
    }
  } finally {
    writer.close();
  }
});

test("legacy Seen binding joins its write and does not emit a Seen event", async () => {
  const f = open(await fixture(), []);
  try {
    const seen = f.seen;
    const calls: string[] = [];
    seen.acknowledge("alice", root, 20);
    const stop = seen.listen(({ session }) => calls.push(session));
    assertThrows(
      () =>
        seen.db.write((tx) => {
          seen.bindLegacyTerminal(root, 20, "exact", tx);
          assertEquals(seen.runTerminal("alice", root, "exact"), 20);
          throw new Error("roll back");
        }),
      Error,
      "roll back",
    );
    assertEquals(seen.runTerminal("alice", root, "exact"), 0);
    seen.db.write((tx) => seen.bindLegacyTerminal(root, 20, "exact", tx));
    seen.bindLegacyTerminal(root, 20, "exact");
    assertEquals(seen.runTerminal("alice", root, "exact"), 20);
    assertEquals(calls, []);
    stop();
  } finally {
    await f.close();
  }
});

test("a newer explicit Open survives older Clear and a newer run remains unseen", async () => {
  const entered = Promise.withResolvers<void>();
  const validate = Promise.withResolvers<void>();
  let holdNext = false;
  const helper = row(success, {
    parentID: root,
    activity: { ...run(20), runID: "run-2" },
  });
  const f = open(await fixture(), [row(root), helper], () => {
    if (!holdNext) return;
    holdNext = false;
    entered.resolve();
    return validate.promise;
  });
  try {
    const opened = { sessionID: success, opened: true };
    await f.rpc.dispatch("sessions.opened", opened);
    holdNext = true;
    const oldClear = f.rpc.dispatch("sessions.acknowledge", {
      scope: "helpers",
      task,
    });
    try {
      await entered.promise;
      await f.rpc.dispatch("sessions.opened", opened);
      // Same millisecond as R2: only the captured run identity separates them.
      f.index.upsert({ ...helper, activity: { ...run(20), runID: "run-3" } });
    } finally {
      validate.resolve();
      await oldClear;
    }
    assertEquals(f.state(success)?.runID, "run-3");
    assertEquals(f.state(success)?.counts.unseen, 1);
    assertEquals(f.state(success)?.opened, true);
  } finally {
    await f.close();
  }
});

test("D72 helpers acknowledge the published roster once and a newer run returns after restart", async () => {
  const directory = await fixture();
  const completed = row(success, { parentID: root, activity: run(20) });
  const rows = [
    row(root),
    completed,
    deliveredFailure,
    row(working, {
      parentID: root,
      activity: { ...run(18), work: { fresh: true, keys: ["run"] } },
    }),
    row(waiting, {
      parentID: root,
      activity: { ...run(19), inputs: { fresh: true, keys: ["question"] } },
    }),
  ];
  let f = open(directory, rows);
  try {
    const params = { scope: "helpers", task };
    assertEquals<unknown>(f.helpers()?.counts, {
      running: 1,
      needsYou: 1,
      finished: 1,
    });
    assertEquals(await f.rpc.dispatch("sessions.acknowledge", params), {
      sessions: [
        { sessionID: success, terminal: 20 },
      ],
    });
    // D78 changes the roster's group order, not what acknowledgement clears.
    assertEquals(f.helpers()?.ids, [waiting, working]);
    assertEquals(f.state(working)?.counts.unseen, 1);
    assertEquals(f.state(waiting)?.counts.unseen, 1);
    assertEquals(await f.rpc.dispatch("sessions.acknowledge", params), {
      sessions: [],
    });
    await f.close();
    f = open(directory, rows);
    assertEquals(f.helpers()?.ids, [waiting, working]);
    assertEquals<unknown>(f.helpers()?.counts, {
      running: 1,
      needsYou: 1,
      finished: 0,
    });
    f.index.upsert({ ...completed, activity: run(23) });
    assertEquals(f.helpers()?.ids, [waiting, success, working]);
    assertEquals<unknown>(f.helpers()?.counts, {
      running: 1,
      needsYou: 1,
      finished: 1,
    });
    await assertRejects(
      () =>
        f.rpc.dispatch("sessions.seen", { sessionID: success, terminal: 24 }),
      Error,
      "Terminal token was not published",
    );
    assertEquals(f.state(success)?.counts.unseen, 1);
    await f.rpc.dispatch("sessions.seen", { sessionID: success, terminal: 23 });
    assertEquals(f.state(success)?.evidence?.helper, undefined);
    assertEquals(f.helpers()?.ids, [waiting, working]);
    assertEquals(f.seen.tokens().find((e) => e.session === success)?.time, 23);
  } finally {
    await f.close();
  }
});

for (const method of ["sessions.seen", "sessions.acknowledge"] as const) {
  test(`${method} clears an advanced terminal for the same run`, async function clearsAdvancedRunTerminal() {
    const runID = "run-a";
    const helper = row(success, {
      parentID: root,
      activity: { ...run(20), runID },
    });
    const f = open(await fixture(), [row(root), helper]);
    try {
      assertEquals(f.state(success)?.counts.unseen, 1);
      assertEquals(
        await f.rpc.dispatch("sessions.seen", {
          sessionID: success,
          terminal: 20,
          runID,
        }),
        20,
      );
      assertEquals(f.seen.runTerminal("alice", success, runID), 20);
      assertEquals(f.state(success)?.counts.unseen, 0);

      f.index.upsert({ ...helper, activity: { ...run(27), runID } });
      assertEquals(f.state(success)?.terminal, 27);
      assertEquals(f.state(success)?.state, "finished");
      assertEquals(f.state(success)?.counts.unseen, 1);
      if (method === "sessions.seen") {
        assertEquals(
          await f.rpc.dispatch(method, {
            sessionID: success,
            terminal: 27,
            runID,
          }),
          27,
        );
      } else {
        assertEquals(await f.rpc.dispatch(method, { scope: "helpers", task }), {
          sessions: [{ sessionID: success, terminal: 27, runID }],
        });
      }
      assertEquals(f.state(success)?.counts.unseen, 0);
      assertEquals(f.state(success)?.state, "none");
      assertEquals(f.seen.runTerminal("alice", success, runID), 27);
      assertEquals(f.seen.runTerminal("alice", success, "run-b"), 0);
      assertEquals(f.seen.runTerminal("bob", success, runID), 0);
    } finally {
      await f.close();
    }
  });
}

test("D91 Clear acknowledges terminals without closing explicitly opened helpers", async () => {
  const completed = row(success, { parentID: root, activity: run(20) });
  const f = open(await fixture(), [row(root), completed, deliveredFailure]);
  try {
    for (const sessionID of [success, failure]) {
      await f.rpc.dispatch("sessions.opened", { sessionID, opened: true });
    }
    assertEquals(
      await f.rpc.dispatch("sessions.acknowledge", { scope: "helpers", task }),
      {
        sessions: [{ sessionID: success, terminal: 20 }],
      },
    );
    assertEquals(f.state(success)?.state, "none");
    assertEquals(f.state(failure)?.state, "none");
    assertEquals(f.state(failure)?.outcome, "failed");
    assertEquals(f.helpers()?.ids, [failure, success]);
    assertEquals(f.helpers()?.counts.opened, 2);
    assertEquals(
      await f.rpc.dispatch("sessions.acknowledge", {
        scope: "subtree",
        sessionID: root,
      }),
      { sessions: [] },
    );
    assertEquals(f.helpers()?.ids, [failure, success]);
    await f.rpc.dispatch("sessions.opened", {
      sessionID: success,
      opened: false,
    });
    assertEquals(f.helpers()?.ids, [failure]);
    assertEquals(f.helpers()?.counts.opened, 1);
  } finally {
    await f.close();
  }
});

test("subtree acknowledgement covers its own run and all checkouts without settling a live permission", async () => {
  const f = open(await fixture(), [
    row(root, { activity: run(10) }),
    deliveredFailure,
    row(nested, {
      parentID: failure,
      directory: "/p-checkout",
      activity: {
        ...run(24),
        permissions: { fresh: true, keys: ["permission"] },
      },
    }),
    row("tstv1-other-root", { activity: run(25) }),
  ]);
  try {
    f.clock.runNext();
    assertEquals(f.state(nested)?.cause, "permission");
    const result = await f.rpc.dispatch("sessions.acknowledge", {
      scope: "subtree",
      sessionID: root,
    }) as { sessions: { sessionID: string; terminal: number }[] };
    assertEquals(
      new Map(result.sessions.map((e) => [e.sessionID, e.terminal])),
      new Map([[root, 10], [nested, 24]]),
    );
    assertEquals(f.state(root)?.counts.unseen, 0);
    assertEquals(f.state(root)?.evidence?.descendants.unseen, 0);
    assertEquals(f.state(failure)?.outcome, "failed");
    assertEquals(f.state(nested)?.cause, "permission");
    assertEquals(f.state(nested)?.state, "blocked");
    assertEquals(f.state("tstv1-other-root")?.counts.unseen, 1);
  } finally {
    await f.close();
  }
});

test("closing a task clears explicit opens for all its members without acknowledging finishes", async () => {
  const directory = await fixture();
  const second = "tstv1-second", other = "tstv1-other-root";
  const rows = [
    row(root, { activity: run(10) }),
    deliveredFailure,
    row(nested, { parentID: failure, directory: "/p-checkout" }),
    row(second, { activity: run(21) }),
    row(other),
  ];
  const members = [root, failure, nested, second];
  let f = open(directory, rows);
  try {
    const task = await f.rpc.dispatch("tasks.create", {
      directory: "/p",
      name: "Close this task",
      sessions: [root, second],
    }) as { id: string };
    await f.rpc.dispatch("sessions.seen", { sessionID: root, terminal: 10 });
    for (const sessionID of [...members, other]) {
      await f.rpc.dispatch("sessions.opened", { sessionID, opened: true });
      assertEquals(f.state(sessionID)?.opened, true, sessionID);
    }
    f.seen.setOpened("bob", nested, true);
    await f.rpc.dispatch("tasks.close", { id: task.id });
    for (const id of members) assertEquals(f.state(id)?.opened, undefined, id);
    assertEquals(f.state(other)?.opened, true);
    assertEquals(f.state(second)?.counts.unseen, 1);
    await f.close();
    f = open(directory, rows);
    assertEquals(
      f.seen.tokens().filter((record) => record.opened).map(
        ({ user, session }) => [user, session],
      ),
      [["alice", other], ["bob", nested]],
    );
    assertEquals(
      f.seen.tokens().find(({ user, session }) =>
        user === "alice" && session === root
      )?.time,
      10,
    );
  } finally {
    await f.close();
  }
});
