// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import type {
  EntityState,
  ProjectSummary,
  ServerFrame,
  TaskRecord,
} from "@otk/protocol";
import { entityKey } from "@otk/protocol";
import {
  createEntityStateStore,
  entityFresh,
  entityUnseenCount,
  lamp,
  sessionActivity,
  sessionTerminals,
} from "../entity-state.ts";
import { classifyProject, createInbox, inboxProjects } from "../inbox.ts";
import { createProjectProjection } from "../project-projection.ts";
import { choiceSettled, createApprovals } from "../approvals.ts";
import { durableChoices } from "../publish-intent.ts";
import { createTaskActions, createTaskIntents } from "../task-actions.ts";
import { createServerResources } from "../server-resources.ts";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import { createSessionActions } from "../session-actions.ts";
import { resolveProjectLanding } from "../shell-navigation.ts";
import { createTranscript } from "../transcript.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import type { SidecarConnection } from "../connection.ts";
import { shellEntry, shellFixture } from "./shell-fixture.ts";

const counts = (over: Partial<EntityState["counts"]> = {}) => ({
  blocked: 0,
  working: 0,
  finished: 0,
  unseen: 0,
  ...over,
});

const asking = (permission: string): EntityState["evidence"] => ({
  work: false,
  permissions: 1,
  questions: 0,
  descendants: counts(),
  requests: { permissions: [{ id: permission }], questions: [] },
});

const summary = (
  directory: string,
  extra: Partial<ProjectSummary> = {},
): ProjectSummary => ({
  directory,
  scopes: [directory],
  topology: {
    repoID: `repo:${directory}`,
    leafDirectory: directory,
    canonicalRoot: directory,
  },
  status: "none",
  sessionCount: 1,
  unseenCount: 0,
  lastActivity: 100,
  authority: "current",
  ...extra,
});

const task = (id: string, directory: string): TaskRecord => ({
  id,
  directory,
  name: `Task ${id}`,
  order: 0,
  sessions: [],
});

const welcome = (principal = "alice"): ServerFrame => ({
  t: "welcome",
  protocol: 1,
  identity: { build: "b1", instance: `inst-${Math.random()}` },
  requests: {
    principal,
    window: { id: "w1", timeoutMs: 30_000 },
  },
} as unknown as ServerFrame);

Deno.test("D1: reconnect selectedEntity exposes only the selected entity as fresh until inbox.snapshot", () => {
  const servers = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["prompt"],
    } as SidecarState],
  });
  let receive!: (id: string, frame: ServerFrame) => void;
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    viewEpoch: 2,
    attention: new RequestLifetimes(),
    requests: { clientID: "c1" },
    rpc: {
      intent: () => ({ clientID: "c1", key: "k1" }),
      call: () => Promise.resolve(undefined),
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;
  const resources = createServerResources({
    index: createIndex(),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: servers.state,
        subscribe: servers.subscribe,
        connection: () => conn,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });
  try {
    const selected: EntityState = {
      kind: "session",
      id: "tstv1-sel",
      state: "working",
      previous: "none",
      counts: counts({ working: 1 }),
    };
    const other: EntityState = {
      kind: "session",
      id: "tstv1-other",
      state: "blocked",
      previous: "working",
      counts: counts({ blocked: 1 }),
      evidence: asking("p2"),
    };
    receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [shellEntry("tstv1-sel"), shellEntry("tstv1-other")],
    });
    receive("local", {
      t: "inbox.snapshot",
      epoch: 2,
      generation: "g1",
      revision: 0,
      entityRevision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {
          "session:tstv1-sel": selected,
          "session:tstv1-other": other,
        },
      },
    });
    const entities = resources.inbox("local").entities;
    assertEquals(lamp(entities, "session:tstv1-sel"), "working");
    assertEquals(lamp(entities, "session:tstv1-other"), "blocked");

    // Reconnect welcome stales the whole replica.
    receive("local", welcome("alice"));
    assertEquals(entities.isStale, true);
    assertEquals(lamp(entities, "session:tstv1-sel"), "none");
    assertEquals(lamp(entities, "session:tstv1-other"), "none");

    // selectedEntity un-stales ONLY session:tstv1-sel, never session:tstv1-other.
    receive("local", {
      t: "inbox.selectedEntity",
      epoch: 2,
      generation: "g2",
      entityRevision: 1,
      sessionID: "tstv1-sel",
      value: {
        ...selected,
        state: "finished",
        counts: counts({ finished: 1, unseen: 1 }),
        evidence: asking("p1"),
      },
    });
    assertEquals(entities.isStale, true);
    assertEquals(entityFresh(entities, "session:tstv1-sel"), true);
    assertEquals(lamp(entities, "session:tstv1-sel"), "finished");
    assertEquals(entityFresh(entities, "session:tstv1-other"), false);
    assertEquals(lamp(entities, "session:tstv1-other"), "none");
    assertEquals(
      resources.projected("local", "tstv1-sel")?.activity?.permissions?.keys,
      ["p1"],
    );
    assertEquals(
      resources.projected("local", "tstv1-other")?.activity?.permissions,
      { keys: [], fresh: false },
    );

    // Full inbox.snapshot clears global staleness.
    receive("local", {
      t: "inbox.snapshot",
      epoch: 2,
      generation: "g2",
      revision: 0,
      entityRevision: 2,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {
          "session:tstv1-sel": selected,
          "session:tstv1-other": other,
        },
      },
    });
    assertEquals(entities.isStale, false);
    assertEquals(lamp(entities, "session:tstv1-other"), "blocked");
  } finally {
    resources.stop();
  }
});

Deno.test("D1: a task receipt proves an unchanged entity fresh while the replica is stale", () => {
  const inbox = createInbox({
    call: () => Promise.resolve(undefined as never),
  });
  const entity: EntityState = {
    kind: "session",
    id: "s1",
    state: "working",
    previous: "none",
    counts: counts({ working: 1 }),
  };
  const published: (readonly string[])[] = [];
  try {
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 0,
      entityRevision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: { "session:s1": entity },
      },
    });
    inbox.observeChanges((changes) => published.push(changes.entities ?? []));
    const receipt = (entityRevision: number) =>
      inbox.taskProjection({
        generation: "g1",
        revision: 0,
        entityRevision,
        tasks: [],
        entities: [{ key: "session:s1", value: { ...entity } }],
      });
    receipt(2);
    assertEquals(published, []);
    inbox.entities.stale(true);
    receipt(3);
    assertEquals(published, [["session:s1"]]);
  } finally {
    inbox.stop();
  }
});

Deno.test("D3: mergeProjectTasks(DirB) never contaminates DirA inbox.tasks or poisons DirB evidence", () => {
  const scope: string | undefined = "/dirA";
  const inbox = createInbox(
    { call: () => Promise.resolve(undefined as never) },
    undefined,
    undefined,
    () => 1,
    () => true,
    () => scope,
  );
  try {
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 0,
      taskRevision: 1,
      inbox: {
        projects: [],
        tasks: [task("t-a1", "/dirA")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/dirA": summary("/dirA"), "/dirB": summary("/dirB") },
      },
    });
    inbox.mergeProjectTasks!("/dirB", [task("t-b1", "/dirB")]);
    assertEquals(inbox.state.inbox.tasks.map((t) => t.id), ["t-a1"]);
    assertEquals(inbox.projectTasks("/dirB")?.map((t) => t.id), ["t-b1"]);

    // Subsequent snapshot for /dirA must NOT poison t-b1 in /dirB's evidence map.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 1,
      taskRevision: 2,
      inbox: {
        projects: [],
        tasks: [task("t-a1", "/dirA"), task("t-a2", "/dirA")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/dirA": summary("/dirA"), "/dirB": summary("/dirB") },
      },
    });
    assertEquals(inbox.state.inbox.tasks.map((t) => t.id), ["t-a1", "t-a2"]);
    inbox.mergeProjectTasks!("/dirB", [
      task("t-b1", "/dirB"),
      task("t-b2", "/dirB"),
    ]);
    assertEquals(inbox.projectTasks("/dirB")?.map((t) => t.id), [
      "t-b1",
      "t-b2",
    ]);
  } finally {
    inbox.stop();
  }
});

Deno.test("D3: a receipt before a scope's first baseline leaves its list revalidating", () => {
  let scope = "/dirA";
  const inbox = createInbox(
    { call: () => Promise.resolve(undefined as never) },
    undefined,
    undefined,
    () => 1,
    () => true,
    () => scope,
  );
  const baseline = (revision: number, tasks: TaskRecord[]) =>
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision,
      taskRevision: revision,
      inbox: {
        projects: [],
        tasks,
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/dirA": summary("/dirA"), "/dirB": summary("/dirB") },
      },
    });
  try {
    baseline(0, [task("t-a1", "/dirA")]);
    scope = "/dirB";
    inbox.taskProjection({
      generation: "g1",
      revision: 1,
      entityRevision: 0,
      tasks: [task("t-b1", "/dirB")],
      entities: [],
    });
    assertEquals(inbox.projectTasks("/dirB")?.map((t) => t.id), ["t-b1"]);
    assertEquals(inbox.tasksRevalidating!("/dirB"), true);
    baseline(2, [task("t-b1", "/dirB"), task("t-b2", "/dirB")]);
    assertEquals(inbox.projectTasks("/dirB")?.length, 2);
    assertEquals(inbox.tasksRevalidating!("/dirB"), false);
  } finally {
    inbox.stop();
  }
});

Deno.test("D4: stale-fenced selectors, ProjectProjection staleness subscription, and shared classifyProject", () => {
  const key = entityKey("session", "s1");
  const projKey = entityKey("project", "/proj");
  const data: Record<string, EntityState> = {
    [key]: {
      kind: "session",
      id: "s1",
      state: "finished",
      previous: "working",
      counts: counts({ finished: 1, unseen: 2 }),
      terminals: {
        running: 1,
        count: 1,
        state: "working",
      } as EntityState["terminals"],
    },
    [projKey]: {
      kind: "project",
      id: "/proj",
      state: "finished",
      previous: "working",
      counts: counts({ finished: 1, unseen: 3 }),
    },
  };
  const store = createEntityStateStore({ read: () => data });
  const projection = createProjectProjection({
    entry: () => undefined,
    entities: () => store,
  });
  try {
    projection.inbox({
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      summaries: {
        "/proj": summary("/proj", { locationForms: 1, hasSessions: false }),
      },
    });
    assertEquals(sessionTerminals(store, key)?.count, 1);
    assertEquals(entityUnseenCount(store, key), 2);
    assertEquals(projection.row("/proj", 0)?.unseenCount, 3);

    // Staleness invalidates row() memoization even without inbox.observeChanges.
    store.stale(true);
    assertEquals(sessionTerminals(store, key), undefined);
    assertEquals(entityUnseenCount(store, key), 0);
    assertEquals(projection.row("/proj", 0)?.unseenCount, null);

    store.stale(false);
    assertEquals(projection.row("/proj", 0)?.unseenCount, 3);

    // Shared classifyProject keeps inboxProjects and ProjectProjection aligned on locationForms.
    const classified = classifyProject({
      summary: summary("/proj", { locationForms: 1, hasSessions: false }),
      entity: data[projKey],
      memberCount: 0,
      liveMember: false,
      tasksCount: 0,
      addedLive: false,
    });
    assertEquals(classified.present, true);
    assertEquals(
      inboxProjects([], {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/proj": summary("/proj", { locationForms: 1, hasSessions: false }),
        },
        entities: data,
      }, 0).map((p) => p.directory),
      ["/proj"],
    );
  } finally {
    projection.stop();
    store.stop();
  }
});

Deno.test("E1: sessionActivity unifies nativeRun, continuation, retry, and ledgerRunning; background work is not a run", () => {
  const key = entityKey("session", "s1");
  let entity: EntityState = {
    kind: "session",
    id: "s1",
    state: "none",
    previous: "none",
    counts: counts(),
    evidence: {
      work: false,
      permissions: 0,
      questions: 0,
      descendants: counts(),
    },
  };
  const store = createEntityStateStore({ read: () => ({ [key]: entity }) });
  try {
    assertEquals(sessionActivity(store, key), {
      running: false,
      abortable: false,
      blocksRevert: false,
      queuesPrompts: false,
    });
    assertEquals(sessionActivity(store, key, true).running, true);
    for (
      const evidence of [
        { work: false, nativeRun: true as const },
        { work: false, continuation: true as const },
        { work: false, retry: { attempt: 1 } },
      ]
    ) {
      entity = {
        ...entity,
        evidence: {
          ...entity.evidence!,
          nativeRun: undefined,
          continuation: undefined,
          retry: undefined,
          ...evidence,
        },
      };
      store.observe([key], "live");
      assertEquals(sessionActivity(store, key), {
        running: true,
        abortable: true,
        blocksRevert: true,
        queuesPrompts: true,
      });
    }
    // A background shell or helper alone (work evidence, no native run) is not
    // the session's own run: the composer stays available and prompts don't queue.
    entity = {
      ...entity,
      evidence: {
        ...entity.evidence!,
        nativeRun: undefined,
        continuation: undefined,
        retry: undefined,
        work: true,
      },
    };
    store.observe([key], "live");
    assertEquals(sessionActivity(store, key), {
      running: false,
      abortable: false,
      blocksRevert: false,
      queuesPrompts: false,
    });
    store.stale(true);
    assertEquals(sessionActivity(store, key).running, false);
  } finally {
    store.stop();
  }
});

Deno.test("F1: approvals clears snapshot/placed on principal switch and resets epoch-scoped flight revision on restart", async () => {
  let currentPrincipal = "alice";
  const storageData = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => void storageData.set(k, v),
    removeItem: (k: string) => void storageData.delete(k),
    clear: () => storageData.clear(),
    key: () => null,
    get length() {
      return storageData.size;
    },
  } as Storage;
  let seq = 0;
  let callCount = 0;
  const approvals = createApprovals(
    {
      call: (method) => {
        if (method === "permission.auto") {
          callCount++;
          return Promise.resolve(
            { revision: callCount === 1 ? 5 : 0 } as never,
          );
        }
        return Promise.resolve(undefined as never);
      },
    },
    () => undefined,
    createState,
    undefined,
    {
      storage,
      key: "approvals",
      clientID: "c1",
      principal: () => currentPrincipal,
      intent: () => ({ clientID: "c1", key: `k-${++seq}` }),
      failed: () => {},
    },
  );
  try {
    approvals.receive(welcome("alice"));
    approvals.receive({
      t: "approvals",
      approvals: { enabled: [], revision: 5, decisions: {} },
    });
    approvals.adoptCreatedPolicy("tstv1-new", {
      effective: true,
      selected: true,
      projectEnabled: false,
    });
    assertEquals(approvals.policy("tstv1-new").on, true);

    approvals.setAuto("tstv1-a", true);
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(callCount, 1);

    // Same-principal restart resets server snapshot revision back to 0: choice re-pumps instead of wedging.
    approvals.receive(welcome("alice"));
    approvals.receive({
      t: "approvals",
      approvals: {
        enabled: ["tstv1-a"],
        revision: 0,
        decisions: {
          "tstv1-a": { id: "tstv1-a", scope: "session", enabled: true },
        },
      },
    });
    await Promise.resolve();
    assertEquals(approvals.policy("tstv1-a").requested, undefined);

    // Principal switch clears snapshot and placed.
    currentPrincipal = "bob";
    approvals.receive(welcome("bob"));
    assertEquals(approvals.state.snapshot.revision, -1);
    assertEquals(approvals.policy("tstv1-new").on, false);
    assertEquals(approvals.policyReady("tstv1-new"), false);
  } finally {
    approvals.stop();
  }
});

Deno.test("F1: a choice in flight across a restart settles by proof, not by the old process's revision", async () => {
  const snapshot = (revision: number, enabled: string[]): ServerFrame => ({
    t: "approvals",
    approvals: {
      enabled,
      revision,
      decisions: Object.fromEntries(
        enabled.map((id) => [id, { id, scope: "session", enabled: true }]),
      ),
      projectFallbacks: { "tstv1-a": false },
    },
  });
  const receipt = Promise.withResolvers<{ revision: number }>();
  let calls = 0;
  const approvals = createApprovals(
    {
      call: () => {
        calls++;
        // The request owner joins a resend to the operation still pending.
        return receipt.promise as never;
      },
    },
    () => undefined,
    createState,
  );
  try {
    approvals.receive(welcome());
    approvals.receive(snapshot(40, []));
    approvals.setAuto("tstv1-a", true);
    await Promise.resolve();
    assertEquals(calls, 1);
    approvals.receive(welcome());
    approvals.receive(snapshot(0, []));
    await Promise.resolve();
    assertEquals(calls, 2);
    receipt.resolve({ revision: 41 });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(approvals.policy("tstv1-a").requested?.choice, true);
    approvals.receive(snapshot(1, ["tstv1-a"]));
    assertEquals(approvals.policy("tstv1-a").requested, undefined);
  } finally {
    approvals.stop();
  }
  const sent = { started: true as const, revision: 41, epoch: 2 };
  assertEquals(choiceSettled(sent, 2, 1, true), false);
  assertEquals(choiceSettled({ ...sent, restored: true }, 2, 1, true), true);
  assertEquals(choiceSettled({ ...sent, restored: true }, 2, 1, false), false);
  assertEquals(choiceSettled(sent, 2, 41, true), true);
  assertEquals(choiceSettled(sent, 3, 41, true), false);
  assertEquals(
    choiceSettled({ started: true, restored: true }, 2, 99, true),
    false,
  );
});

Deno.test("F1: durableChoices reconciles stored intents via check/identify before re-pumping", async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  } as Storage;
  data.set(
    "k:alice",
    JSON.stringify([[
      "setting-a",
      {
        value: { enabled: true },
        intent: { clientID: "c1", key: "i-settled" },
      },
    ]]),
  );
  let ran = 0;
  let staged = 0;
  const owner = durableChoices<{ enabled: boolean }>({
    storage,
    storageKey: (p) => `k:${p}`,
    intent: () => ({ clientID: "c1", key: "i-next" }),
    publish: () => {},
    ready: () => true,
    restore: (_k, v) => v,
    run: () => {
      ran++;
      return Promise.resolve();
    },
    failed: () => {},
    identify: () => ({ method: "programs.auto" }),
    check: {
      stageStorage: (probes, cb) => {
        staged++;
        cb(() => ({ state: "settled" }) as never);
        return probes.length > 0;
      },
    },
  });
  try {
    owner.attach("c1", "alice");
    await Promise.resolve();
    assertEquals(staged, 1);
    assertEquals(ran, 0);
    assertEquals(owner.requested("setting-a"), undefined);
  } finally {
    owner.stop();
  }
});

Deno.test("F1: TaskActions routes remove/reorder through TaskIntents and keys add/move/remove by sessionID", async () => {
  const calls: Array<{ method: string; owner?: string; params: unknown }> = [];
  const gates = new Map<string, PromiseWithResolvers<unknown>>();
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    principal: "alice",
    requests: { clientID: "c1" },
    rpc: {
      intent: () => ({ clientID: "c1", key: `k-${calls.length}` }),
      call: (method: string, params: unknown, opts?: { owner?: string }) => {
        calls.push({ method, owner: opts?.owner, params });
        const d = Promise.withResolvers<unknown>();
        gates.set(`${method}:${calls.length}`, d);
        return d.promise;
      },
    },
  } as unknown as SidecarConnection;
  const intents = createTaskIntents({ connection: () => conn });
  const actions = createTaskActions(conn.rpc as never, "/proj", intents);

  const pAdd = actions.add({ id: "task-1" }, "tstv1-s1");
  const pMove = actions.move({
    id: "task-1",
    sessionID: "tstv1-s1",
    destination: { kind: "task", id: "task-2" },
  });
  const pRemove = actions.remove({ id: "task-2" }, "tstv1-s1");
  const pReorder = actions.reorder(["task-2", "task-1"]);
  await Promise.resolve();
  await Promise.resolve();

  // add and reorder run concurrently on distinct keys; move/remove queue behind add on sessionID.
  assertEquals(calls.map((c) => [c.method, c.owner]), [
    ["tasks.addSession", "tstv1-s1"],
    ["tasks.reorder", "/proj"],
  ]);
  gates.get("tasks.addSession:1")!.resolve({});
  gates.get("tasks.reorder:2")!.resolve({});
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  // `remove` superseded `move` on the same sessionID conflict key.
  pMove.catch(() => {});
  assertEquals(calls.at(-1)?.method, "tasks.removeSession");
  assertEquals(calls.at(-1)?.owner, "tstv1-s1");
  gates.get("tasks.removeSession:3")!.resolve({});
  await Promise.allSettled([pAdd, pMove, pRemove, pReorder]);
});

Deno.test("F1: InboxModel openQueue is keyed per session, clears choices on clearSeed, and reconciles by sequence", async () => {
  const deferreds = new Map<string, PromiseWithResolvers<boolean>>();
  const started: string[] = [];
  let seq = 0;
  const inbox = createInbox({
    intent: () => ({ clientID: "c1", key: `o-${++seq}` }),
    call: (method, params) => {
      if (method === "sessions.opened") {
        const { sessionID } = params as { sessionID: string };
        started.push(sessionID);
        const d = Promise.withResolvers<boolean>();
        deferreds.set(sessionID, d);
        return d.promise as never;
      }
      return Promise.resolve(undefined as never);
    },
  });
  try {
    const pA = inbox.setOpened("sA", true);
    const pB = inbox.setOpened("sB", true);
    await Promise.resolve();
    // Both sessions dispatch without head-of-line blocking.
    assertEquals(started, ["sA", "sB"]);
    deferreds.get("sB")!.resolve(true);
    await pB;
    assertEquals(inbox.openedMarks().has("sB"), true);

    // clearSeed clears provisional choices when unready.
    inbox.clearSeed!();
    assertEquals(inbox.openedMarks().size, 0);
    deferreds.get("sA")!.resolve(true);
    await pA;
    assertEquals(inbox.openedMarks().size, 0);

    // Equal-content entity replacement (new JS object ref) must NOT prematurely settle a provisional close.
    const row = (opened: boolean): EntityState => ({
      kind: "session",
      id: "sC",
      state: "none",
      previous: "none",
      ...(opened ? { opened: true as const } : {}),
      counts: counts(),
    });
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: { "session:sC": row(true) },
      },
    });
    const pClose = inbox.setOpened("sC", false);
    await Promise.resolve();
    deferreds.get("sC")!.resolve(true);
    await pClose;
    assertEquals(inbox.openedMarks().has("sC"), false);
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: { "session:sC": row(true) },
      },
    });
    // Still provisionally closed because entity content did not advance past baseSeq.
    assertEquals(inbox.openedMarks().has("sC"), false);
    assertNotEquals(inbox.state.inbox.entities?.["session:sC"]?.opened, false);

    // An older baseline under a newer receipt ends at the same content: no advance.
    inbox.taskProjection({
      generation: "g1",
      revision: 1,
      entityRevision: 5,
      tasks: [],
      entities: [{ key: "session:sC", value: row(true) }],
    });
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 2,
      entityRevision: 4,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: { "session:sC": { ...row(true), state: "working" } },
      },
    });
    assertEquals(inbox.state.inbox.entities?.["session:sC"]?.state, "none");
    assertEquals(inbox.openedMarks().has("sC"), false);
  } finally {
    inbox.stop();
  }
});

Deno.test("F2: acknowledgeView enforces staleness/focus/visibility/unseen/runID and permission reply acks parent+helper", async () => {
  const seenCalls: Array<
    { sessionID: string; terminal: number; runID?: string }
  > = [];
  const inbox = createInbox({
    call: (method, params) => {
      if (method === "sessions.seen") {
        seenCalls.push(
          params as { sessionID: string; terminal: number; runID?: string },
        );
      }
      return Promise.resolve(undefined as never);
    },
  });
  try {
    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {
          "session:s1": {
            kind: "session",
            id: "s1",
            state: "finished",
            previous: "working",
            terminal: 99,
            runID: "run-99",
            counts: counts({ finished: 1, unseen: 1 }),
          },
        },
      },
    });
    // Unfocused or hidden refuses to emit.
    assertEquals(
      await inbox.acknowledgeView!({
        sessionID: "s1",
        focused: false,
        visible: true,
      }),
      false,
    );
    assertEquals(
      await inbox.acknowledgeView!({
        sessionID: "s1",
        focused: true,
        visible: false,
      }),
      false,
    );
    // Stale refuses to emit on acknowledgeView (visit: false).
    inbox.entities.stale(true);
    assertEquals(
      await inbox.acknowledgeView!({
        sessionID: "s1",
        focused: true,
        visible: true,
      }),
      false,
    );
    // openSession (visit: true) still saves viewed state with terminal: 0 when stale or unfocused,
    // without clearing the unseen finish.
    assertEquals(
      await inbox.openSession("s1", "/p", 99, {
        focused: true,
        visible: true,
        unseen: true,
      }),
      false,
    );
    inbox.entities.stale(false);
    assertEquals(
      await inbox.openSession("s1", "/p", 99, {
        focused: false,
        visible: true,
        unseen: true,
      }),
      false,
    );
    assertEquals(seenCalls, [
      { sessionID: "s1", terminal: 0 },
      { sessionID: "s1", terminal: 0 },
    ]);
    seenCalls.length = 0;
    // Fresh + focused + visible + unseen emits with runID.
    assertEquals(
      await inbox.acknowledgeView!({
        sessionID: "s1",
        focused: true,
        visible: true,
      }),
      true,
    );
    assertEquals(seenCalls, [{
      sessionID: "s1",
      terminal: 99,
      runID: "run-99",
    }]);
  } finally {
    inbox.stop();
  }

  // Helper permission reply acknowledges both helper and viewed parent.
  const f = shellFixture();
  const actions = createSessionActions(f);
  f.entries("local", [
    shellEntry("tstv1-parent"),
    { ...shellEntry("tstv1-helper"), parentID: "tstv1-parent" },
  ]);
  f.resources.receive("local", {
    t: "inbox.snapshot",
    epoch: 1,
    generation: "g",
    revision: 0,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      entities: {
        "session:tstv1-parent": {
          kind: "session",
          id: "tstv1-parent",
          state: "finished",
          previous: "working",
          terminal: 10,
          counts: counts({ finished: 1, unseen: 1 }),
        },
        "session:tstv1-helper": {
          kind: "session",
          id: "tstv1-helper",
          state: "finished",
          previous: "working",
          terminal: 20,
          counts: counts({ finished: 1, unseen: 1 }),
        },
      },
    },
  });
  f.resources.sidecars.connection("local").attention.receive({
    op: "permission.upsert",
    request: {
      id: "perm-1",
      sessionID: "tstv1-helper",
      permission: "bash",
      patterns: [],
      options: [],
    },
  } as never);
  f.session.state.selection = { sidecarId: "local", sessionID: "tstv1-parent" };
  try {
    await actions.permission({
      sidecarId: "local",
      sessionID: "tstv1-helper",
      requestID: "perm-1",
      optionId: "allow-once",
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const seen = f.calls.filter(([, m]) => m === "sessions.seen").map(
      ([, , p]) => (p as { sessionID: string }).sessionID,
    ).sort();
    assertEquals(seen, ["tstv1-helper", "tstv1-parent"]);
  } finally {
    actions.dispose();
    f.resources.stop();
  }
});

Deno.test("G1 & E1: resolveProjectLanding handles failed, TranscriptOwner.syncWork honors retry, and failNewest preserves error when schedule cannot retry", async () => {
  assertEquals(resolveProjectLanding(undefined, "failed"), "failed");
  assertEquals(resolveProjectLanding("loading", "failed"), "failed");

  const key = entityKey("session", "tstv1-s1");
  const entity: EntityState = {
    kind: "session",
    id: "tstv1-s1",
    state: "working",
    previous: "none",
    counts: counts({ working: 1 }),
    evidence: {
      work: false,
      retry: { attempt: 1 },
      permissions: 0,
      questions: 0,
      descendants: counts(),
    },
  };
  const entities = createEntityStateStore({ read: () => ({ [key]: entity }) });
  let activePolicy:
    | {
      window: number;
      page: number;
      older: number;
      retryms: number;
      gaps: number;
    }
    | undefined = { window: 50, page: 20, older: 20, retryms: 1000, gaps: 10 };
  const connection = {
    base: new URL("http://127.0.0.1:1502/"),
    attention: new RequestLifetimes(),
    messages: undefined,
    subscribe: () => () => {},
    supports: () => false,
    readPermissions: () => Promise.resolve([]),
    rpc: {
      intent: () => ({ clientID: "c1", key: "k1" }),
      call: () => {
        activePolicy = undefined;
        return Promise.reject(new TypeError("network down"));
      },
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;
  const owner = createTranscript(
    { sidecarId: "local", sessionID: "tstv1-s1" },
    () => connection,
    () => undefined,
    (read) => read(),
    undefined,
    () => activePolicy as never,
    entities,
  );
  try {
    // E1: retry backoff marks TranscriptProjection busy (queuesPrompts).
    owner.selected(true);
    owner.temperature("screen");
    assertEquals(owner.projection.busy(true), false);
    // G1: with no retry policy, schedule() returns false so failNewest keeps error and clears loading.
    await owner.refetch().catch(() => {});
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(owner.state.loading, false);
    assertNotEquals(owner.state.error, undefined);
  } finally {
    owner.stop();
    entities.stop();
  }
});

Deno.test("F2: a reply acknowledges the finish shown when it started, never a newer one", async () => {
  for (const finishes of [false, true]) {
    const f = shellFixture();
    const actions = createSessionActions(f);
    f.entries("local", [
      shellEntry("tstv1-viewed"),
      shellEntry("tstv1-asking"),
    ]);
    const inbox = (revision: number, terminal: number) =>
      f.resources.receive("local", {
        t: "inbox.snapshot",
        epoch: 1,
        generation: "g",
        revision,
        entityRevision: revision,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
          entities: {
            "session:tstv1-viewed": {
              kind: "session",
              id: "tstv1-viewed",
              state: "finished",
              previous: "working",
              terminal,
              counts: counts({ finished: 1, unseen: 1 }),
            },
          },
        },
      });
    inbox(0, 10);
    const { attention } = f.resources.sidecars.connection("local");
    attention.receive({
      op: "permission.upsert",
      request: {
        id: "perm-1",
        sessionID: "tstv1-asking",
        permission: "bash",
        patterns: [],
        options: [],
      },
    } as never);
    f.session.state.selection = {
      sidecarId: "local",
      sessionID: "tstv1-viewed",
    };
    try {
      const reply = actions.permission({
        sidecarId: "local",
        sessionID: "tstv1-asking",
        requestID: "perm-1",
        optionId: "allow-once",
      });
      if (finishes) inbox(1, 11);
      await reply;
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assertEquals(
        f.calls.filter(([, m]) => m === "sessions.seen").map(([, , p]) =>
          (p as { terminal: number }).terminal
        ),
        finishes ? [] : [10],
      );
    } finally {
      actions.dispose();
      f.resources.stop();
    }
  }
});
