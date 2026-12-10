// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  ProjectOrderStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  requestReadProjections,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { projectCreatedSessionAcks } from "../../../core/features/created-session-commands.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { IndexView } from "../../../core/index/view.ts";
import type { IndexMetadata, ServerFrame, ViewLease } from "@otk/protocol";
import {
  createInbox,
  createIndex,
  createTabs,
  Rpc,
  sessionTree,
} from "@otk/client";
import { entityKey, type EntityState } from "@otk/protocol";
import type { TerminalChange } from "../../../core/terminals/tracking.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { projectMetadataAcks } from "../../../core/storage/project-metadata-commands.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

const rejectRank =
  "CREATE TRIGGER reject_rank BEFORE INSERT ON project_order BEGIN SELECT RAISE(ABORT, 'test rank failure'); END";

function observeProjectPublication(inbox: InboxFeature, path: string) {
  const frames: string[] = [];
  const published = Promise.withResolvers<void>();
  const unlisten = inbox.listen((frame) => {
    if (frame.t !== "inbox.patch") return;
    for (const op of frame.ops) {
      if (op.op !== "project.upsert" || op.project.directory !== path) continue;
      frames.push("row");
      published.resolve();
    }
  });
  const unordered = inbox.projectOrder.listen((user) => {
    if (inbox.projectOrder.committedDirectory(user, path)) frames.push("order");
  });
  return {
    frames,
    published: published.promise,
    stop() {
      unordered();
      unlisten();
    },
  };
}

Deno.test("projects.add reports failed order admission and publishes the saved project after retry", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 0 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
  );
  const calls: unknown[] = [];
  const rpc = new RpcRegistry(stub({}, calls), db);
  inbox.register(rpc);
  const { frames, published, stop } = observeProjectPublication(inbox, path);
  try {
    db.connection.exec(rejectRank);
    const error = await assertRejects(
      () => rpc.dispatch("projects.add", { directory: path }),
      ExecutionFailure,
    );
    assertEquals(error.failure.facts?.outcome, "rejected");
    assert(
      error.cause instanceof Error &&
        /test rank failure/.test(error.cause.message),
    );
    const added = stores.projects.find("local", path);
    assert(
      added?.added,
      "the project record is committed despite the failed result",
    );
    assertEquals(inbox.get().projects, []);
    assertEquals(stores.tasks.list(), []);
    assertEquals(frames, []);
    db.connection.exec("DROP TRIGGER reject_rank");
    await bounded("saved project rank recovery", published);
    assertEquals(frames, ["order", "row"]);
    assertEquals(inbox.get().projects, [added]);
    assertEquals(calls, [["create", { directory: path }]]);
  } finally {
    stop();
    inbox.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

test("worker projects.add reports failed order admission and publishes the saved project after retry", async function rejectedProjectOrder() {
  const statePath = await tempDir("add-writer-");
  const path = await tempDir("add-project-");
  const user = "local";
  let inbox: InboxFeature | undefined;
  let coordinator: RequestCoordinator | undefined;
  let stop: (() => void) | undefined;
  const store = await openApplicationDurableStore({
    statePath,
    busyms: 5000,
    reads(queries) {
      return {
        projects: new Projects(queries),
        order: new ProjectOrderStore(queries),
        tasks: new Tasks(queries),
        seen: new Seen(queries),
        finishes: new Finishes(queries),
        templates: new ProjectTemplates(queries),
        requests: requestReadProjections(queries),
      };
    },
    apply(publication): undefined {
      const { projects, tasks, seen } = store.read;
      if (publication.name === "projectOrderAdmission") {
        return inbox!.applyProjectOrder(publication.value);
      }
      if (publication.name === "projects.materialize") {
        return projectMetadataAcks(projects)(publication);
      }
      return projectCreatedSessionAcks(tasks, seen, projects)(publication);
    },
  });
  function trigger(sql: string) {
    const db = new OtkDb(statePath, [], { busyms: 5000 });
    try {
      db.connection.exec(sql);
    } finally {
      db.close();
    }
  }
  try {
    const feature = inbox = new InboxFeature(
      store.read,
      new IndexStore(),
      user,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      store.read.requests,
      undefined,
      {
        execute: (command, lane) => store.execute(command, lane),
        diagnostic() {},
      },
    );
    await feature.ready();
    await feature.joinAcknowledgedObservations();
    const observation = observeProjectPublication(feature, path);
    stop = observation.stop;
    trigger(rejectRank);
    const calls: unknown[] = [];
    const rpc = new RpcRegistry(stub({}, calls), undefined);
    feature.register(rpc);
    const repository = new DurableRequestRepository(store);
    const requests = coordinator = new RequestCoordinator({
      registry: rpc,
      receipts: new DurableStorageRequests(repository),
      policy: cfg().requests,
    });
    await requests.start();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: requests.window().id,
    };
    const settled = Promise.withResolvers<
      Extract<ServerFrame, { t: "request.result" }>
    >();
    await requests.accept(user, {
      t: "request",
      ref,
      method: "projects.add",
      params: { directory: path },
    }, {
      send(event) {
        if (event.t === "request.result") settled.resolve(event);
      },
      lease: {
        id: "add-rank",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    const { outcome } = await bounded(
      "worker project add result",
      settled.promise,
    );
    assert(!outcome.ok, "projects.add must report the rejected rank write");
    assertEquals(outcome.error.facts?.outcome, "rejected");
    assertEquals(outcome.error.retry, "none");
    const key = {
      principal: user,
      client_id: ref.clientID,
      intent_key: ref.key,
    };
    assertEquals(repository.get(key)?.state, "failed");
    assertEquals(repository.get(key)?.receipt_kind, "session-created");
    const saved = store.read.projects.find(user, path);
    assert(
      saved?.added,
      "the project record is committed despite the failed result",
    );
    assertEquals(store.read.tasks.list(), []);
    assertEquals(feature.get().projects, []);
    assertEquals(observation.frames, []);

    trigger("DROP TRIGGER reject_rank");
    await bounded("worker saved project rank recovery", observation.published);
    await feature.joinAcknowledgedObservations();
    assertEquals(observation.frames, ["order", "row"]);
    assertEquals(feature.get().projects, [saved]);
    assertEquals(repository.get(key)?.state, "failed");
    assertEquals(calls, [["create", { directory: path }]]);
  } finally {
    stop?.();
    try {
      await coordinator?.stop();
    } finally {
      try {
        await inbox?.close();
      } finally {
        await store.close();
      }
    }
  }
});

test("first Inbox reload snapshot includes only already ranked saved projects", async function reloadSavedProjects() {
  const user = "local", ranked = "/ranked", unranked = "/saved-only";
  let rankAcks = 0;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("inbox-reload-"),
    busyms: 0,
    reads(queries) {
      return {
        projects: new Projects(queries),
        order: new ProjectOrderStore(queries),
        tasks: new Tasks(queries),
        seen: new Seen(queries),
        finishes: new Finishes(queries),
        templates: new ProjectTemplates(queries),
      };
    },
    apply(publication): undefined {
      if (publication.name === "projectOrderAdmission") rankAcks++;
    },
  });
  const stopWaiting = Promise.withResolvers<void>();
  let inbox: InboxFeature | undefined;
  let projection: ReturnType<InboxFeature["open"]> | undefined;
  try {
    await store.execute({
      name: "projects.discover",
      input: { directories: [ranked, unranked] },
    });
    await store.execute({ name: "projects.materialize", input: { user } });
    await store.execute({
      name: "projectOrderAdmission",
      input: {
        user,
        directories: [ranked],
        revised: [],
        replay: false,
        evidence: { completeIdentity: [] },
      },
    });
    const saved = store.read.projects.get(user, ranked);
    assert(store.read.projects.find(user, unranked));
    assert(store.read.order.alias(user, ranked));
    assertEquals(store.read.order.alias(user, unranked), undefined);
    assertEquals(rankAcks, 1);

    inbox = new InboxFeature(
      store.read,
      new IndexStore(),
      user,
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        // The first connection snapshot must use WAL facts while startup
        // reconciliation is waiting for the writer.
        async execute() {
          await stopWaiting.promise;
          throw new DOMException("Inbox closed", "AbortError");
        },
        diagnostic() {},
      },
    );
    projection = inbox.open(
      () => ({ epoch: 1, directory: ranked, rows: [], crumbs: [] }),
      "reload",
      () => new Set(),
    );
    let first: Extract<ServerFrame, { t: "inbox.snapshot" }> | undefined;
    await projection.inboxSnapshot!(new AbortController().signal, (wire) => {
      first = JSON.parse(wire.join(""));
    });
    assertEquals(first?.inbox.projects, [saved]);
    assertEquals(rankAcks, 1, "reload did not receive a fresh rank ack");
  } finally {
    projection?.close?.();
    const closed = inbox?.close();
    stopWaiting.resolve();
    try {
      await closed;
    } finally {
      await store.close();
    }
  }
});

Deno.test("terminal dependency facts reach the scoped entity owner without changing Inactive policy", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  stores.projects.add("local", "/p");
  stores.projects.inactive("local", "/p", true);
  const index = new IndexStore(), id = "tstv1-terminal-owner";
  index.upsertMetadata({
    id,
    directory: "/p",
    projectID: "p",
    title: "Terminal owner",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  let listener: (change: TerminalChange) => void = () => {};
  const source = {
    counts: {
      ownedSessions: new Map<string, number>(),
      sessions: new Map<string, number>(),
      checkouts: new Map<string, number>(),
    },
    owners: (directory: string) =>
      directory === "/p" ? [...source.counts.sessions.keys()] : [],
    runningIDs: (id: string) =>
      Array.from({ length: source.counts.sessions.get(id) ?? 0 }, (_, i) => i),
    listen(changed: typeof listener) {
      listener = changed;
      return () => {
        listener = () => {};
      };
    },
  };
  feature.terminalDependencies(source);
  const view = { epoch: 1, directory: "/p", crumbs: [], rows: [] };
  const leased = new Set([id]);
  const projection = feature.open(() => view, "dependency-view", () => leased);
  const frames: ServerFrame[] = [];
  let published: (() => void) | undefined;
  projection.listen((frame) => {
    frames.push(frame);
    if (
      frame.t === "inbox.patch" &&
      frame.ops.some((op) => op.op === "entity.upsert" && op.value.id === id)
    ) published?.();
  });
  const publish = async (running: number, count = running) => {
    const receipt = Promise.withResolvers<void>();
    published = receipt.resolve;
    const changedCheckouts =
      (source.counts.checkouts.get("/p") ?? 0) === running ? [] : ["/p"];
    source.counts = {
      ownedSessions: new Map(count ? [[id, count]] : []),
      sessions: new Map(running ? [[id, running]] : []),
      checkouts: new Map(running ? [["/p", running]] : []),
    };
    listener({
      ...source.counts,
      changedSessions: [id],
      changedCheckouts,
    });
    await receipt.promise;
    published = undefined;
  };
  try {
    await projection.snapshot!();
    await publish(0, 1);
    const ownTerminals = () =>
      feature.states.get(entityKey("session", id))?.terminals;
    assertEquals(ownTerminals(), { count: 1, running: 0 });
    assertEquals(index.hierarchy.node(id)?.mandatory, false);
    assertEquals(feature.summaries.values.get("/p")?.status, "none");
    await publish(0);
    assertEquals(ownTerminals(), { count: 0, running: 0 });
    assertEquals(
      frames.flatMap((frame) => frame.t === "inbox.patch" ? frame.ops : [])
        .flatMap((op) =>
          op.op === "entity.upsert" && op.value.id === id
            ? [op.value.terminals]
            : []
        ).slice(-2),
      [{ count: 1, running: 0 }, { count: 0, running: 0 }],
    );
    await publish(2);
    assertEquals(feature.keys(view), [id]);
    assertEquals(feature.keys({ ...view, directory: "/away" }), []);
    assertEquals(index.hierarchy.node(id)?.mandatory, true);
    const session = feature.states.get(entityKey("session", id));
    assertEquals([session?.state, session?.dependencies], ["none", 2]);
    assertEquals(ownTerminals(), { count: 2, running: 2 });
    assertEquals(feature.summaries.values.get("/p")?.status, "dependencies");
    assertEquals(
      feature.states.get(entityKey("project", "/p"))?.dependencies,
      2,
    );
    assertEquals(
      frames.some((frame) =>
        frame.t === "inbox.patch" &&
        frame.ops.some((op) =>
          op.op === "entity.upsert" && op.value.id === id &&
          op.value.dependencies === 2
        )
      ),
      true,
    );
    await publish(0);
    assertEquals(feature.keys(view), []);
    assertEquals(index.hierarchy.node(id)?.mandatory, false);
    assertEquals(feature.summaries.values.get("/p")?.status, "none");
    assertEquals(stores.projects.find("local", "/p")?.inactive, true);
  } finally {
    await feature.stopDependencies();
    projection.close?.();
    feature.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("existing inbox baseline carries body-free entity states alongside legacy projections", () => {
  const rpc = new Rpc(() => {}), consumer = createInbox(rpc);
  const entity: EntityState = {
    kind: "session",
    id: "tstv1-state",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 1 },
    terminal: 10,
    terminalOrigin: "historical",
    evidence: {
      work: true,
      permissions: 0,
      questions: 0,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    },
  };
  const key = entityKey(entity.kind, entity.id);
  try {
    consumer.receive({
      t: "inbox.snapshot",
      generation: "entities",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: { [entity.id]: 10 },
        pathTemplates: [],
        entities: { [key]: entity },
      },
    });
    assertEquals(consumer.state.inbox.entities?.[key], entity);
    assertEquals(consumer.state.inbox.finishes, { [entity.id]: 10 });
  } finally {
    consumer.stop();
    rpc.close();
  }
});

Deno.test("family metadata leases include cross-checkout failures and inputs, but not delivered successes or unrelated sessions", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  const row = (
    id: string,
    directory: string,
    parentID?: string,
  ): IndexMetadata => ({
    id,
    directory,
    parentID,
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  try {
    index.upsertMetadata(row("tstv1-human", "/repo"));
    index.upsertMetadata({
      ...row("tstv1-failed", "/tree", "tstv1-human"),
      activity: { terminal: 10, outcome: "failed" },
    });
    index.upsertMetadata({
      ...row("tstv1-question", "/tree", "tstv1-human"),
      activity: { inputs: { keys: ["question"], fresh: true } },
    });
    index.upsertMetadata({
      ...row("tstv1-delivered", "/tree", "tstv1-human"),
      activity: {
        terminal: 10,
        outcome: "succeeded",
        delivered: { parentID: "tstv1-human", receipt: "report", terminal: 10 },
      },
    });
    index.upsertMetadata({
      ...row("tstv1-unrelated", "/away"),
      activity: { terminal: 10, outcome: "failed" },
    });
    assertEquals(
      feature.keys({
        epoch: 1,
        directory: "/repo",
        selected: "tstv1-human",
        rows: [],
        crumbs: [],
      }).sort(),
      ["tstv1-failed", "tstv1-question"],
    );
  } finally {
    feature.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("inbox admission reconciliation flushes queued live finishes before replay", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const id = "tstv1-live";
  index.upsertMetadata({
    id,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  stores.finishes.observe(id, 10);
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  const projection = feature.open(
    () => ({ epoch: 1, directory: "/p", rows: [id], crumbs: [] }),
    "connection",
    () => new Set([id]),
  );
  const frames: ServerFrame[] = [];
  const stop = projection.listen((frame) => frames.push(frame));
  try {
    await projection.snapshot!();
    projection.entriesChanged?.();
    stores.finishes.observe(id, 20);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const finishes = frames.filter((frame) => frame.t === "inbox.patch")
      .flatMap((frame) =>
        frame.ops.filter((op) => op.op === "finish" && op.time === 20)
          .map(() => ({ admitted: !!frame.admitted }))
      );
    assertEquals(
      finishes,
      [{ admitted: false }],
      "Live finishes cannot be consumed as admission facts",
    );
  } finally {
    stop();
    projection.close?.();
    feature.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("inbox maintains committed keys without baseline SQL or unrelated payloads", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  stores.projects.add("local", "/p");
  stores.tasks.create("/p", "Unrelated", []);
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
  );
  const frames: ServerFrame[] = [];
  inbox.listen((frame) => frames.push(frame));
  await inbox.snapshot();
  await new Promise((yes) => setTimeout(yes, 0));
  frames.length = 0;
  const prepare = db.connection.prepare.bind(db.connection);
  const selects: string[] = [];
  db.connection.prepare = ((sql: string) => {
    if (/^\s*SELECT/i.test(sql)) selects.push(sql);
    return prepare(sql);
  }) as typeof db.connection.prepare;
  try {
    stores.seen.acknowledge("local", "opcv1-ses_a", 1);
    await new Promise((yes) => setTimeout(yes, 0));
    assertEquals(selects, []);
    assertEquals(frames.length, 1);
    const frame = frames[0];
    assertEquals(frame.t, "inbox.patch");
    if (frame.t !== "inbox.patch") throw new Error("Expected keyed patch");
    assertEquals(frame.ops.map((op) => op.op), ["seen"]);
    assertEquals(frame.revision, frame.from + 1);
    assertEquals(inbox.get().tasks[0].name, "Unrelated");
    assertEquals(selects, []);
  } finally {
    inbox.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("bounded inbox baseline completes while committed marks keep changing", async () => {
  const path = await Deno.makeTempDir();
  const db = new OtkDb(path, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  let clock = 0;
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db, () => ++clock),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  for (let i = 0; i < 20; i++) stores.tasks.create("/p", `Task ${i}`, []);
  stores.seen.acknowledge("local", "opcv1-ses_a", ++clock);
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
    undefined,
    1,
  );
  const controller = new AbortController();
  const timer = setInterval(() => {
    stores.seen.acknowledge("local", "opcv1-ses_a", ++clock);
  }, 1);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      inbox.baseline(controller.signal),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error("Baseline waits for mark traffic to stop")),
          1000,
        );
      }),
    ]);
    assertEquals(value.inbox.tasks.length, 20);
    assertEquals(value.inbox.seen["opcv1-ses_a"], clock);
    assertEquals(clock > 1, true);
  } finally {
    clearInterval(timer);
    clearTimeout(deadline);
    controller.abort();
    inbox.close();
    db.close();
    await Deno.remove(path, { recursive: true });
  }
});

for (const changedID of ["tstv1-child", "tstv1-bridge"]) {
  Deno.test(`connection task projection replays inherited membership after ${changedID} changes and view replacement`, async () => {
    const path = await Deno.makeTempDir();
    const db = new OtkDb(path, [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
    ], { busyms: 5000 });
    const stores = {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    };
    const index = new IndexStore();
    const row = (
      id: string,
      directory: string,
      parentID?: string,
    ): IndexMetadata => ({
      id,
      directory,
      parentID,
      title: id,
      projectID: directory,
      timeCreated: 1,
      timeUpdated: 1,
      archived: false,
      status: "idle",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    const root = row("tstv1-root", "/foreign"),
      bridge = row("tstv1-bridge", "/foreign");
    const child = row(
      "tstv1-child",
      "/p",
      changedID === bridge.id ? bridge.id : undefined,
    );
    for (const entry of [root, bridge, child]) index.upsertMetadata(entry);
    const task = stores.tasks.create(root.directory, "Existing foreign task", [
      root.id,
    ]);
    const feature = new InboxFeature(
      stores,
      index,
      "local",
      () => Promise.resolve([]),
    );
    let view: ViewLease = {
      epoch: 1,
      directory: child.directory,
      rows: [child.id],
      crumbs: [],
    };
    const rpc = new Rpc(() => {}), consumer = createInbox(rpc);
    const tabs = createTabs(() => Promise.reject(new Error("No promotion")));
    const replica = createIndex();
    const frames: ServerFrame[] = [];
    const refreshTabs = () => {
      const entries = replica.partition("local");
      tabs.update({
        directory: root.directory,
        entries: entries.filter((row) => row.directory === root.directory),
        context: entries,
        inbox: consumer.state.inbox,
      });
    };
    const lease = new IndexView(
      index,
      () => view,
      (scope) => feature.keys(scope),
      (frame, rows) => {
        if (frame.t !== "index.snapshot" && frame.t !== "index.patch") return;
        frames.push(frame);
        assertEquals(replica.receive("local", frame), true);
        projection.entriesChanged?.(rows);
        refreshTabs();
        lease.applied(view.epoch, frame.rev);
      },
      (entry, scope) => feature.project(entry, scope),
    );
    const projection = feature.open(
      () => view,
      "connection",
      () => lease.ids(),
    );
    const reduce = (frame: ServerFrame) => {
      frames.push(frame);
      consumer.receive(frame);
      refreshTabs();
    };
    const stop = projection.listen((frame) => {
      lease.refresh();
      reduce(frame);
    });
    const stopIndex = index.listen((frame) => lease.refresh(frame));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const membership = () =>
      replica.get("local", child.id)?.hierarchy?.membership;
    const replaceView = async (directory: string, rows: string[]) => {
      view = { ...view, epoch: view.epoch + 1, directory, rows };
      projection.viewChanged?.();
      lease.refresh();
      await tick();
    };
    try {
      lease.snapshot();
      reduce(await projection.snapshot!());
      assertEquals(consumer.state.inbox.tasks, []);
      assertEquals(membership()?.kind, "unassigned");
      const lifetime = new AbortController();
      const ready = tabs.taskReady(task.id, lifetime.signal);
      index.upsertMetadata({
        ...index.getMetadata(changedID)!,
        parentID: root.id,
      });
      await tick();
      lifetime.abort(); // If publication never reaches the view, fail rather than hang.
      assertEquals(
        consumer.state.inbox.tasks.map((task) => task.id),
        [task.id],
        "existing task must arrive without a later task mutation",
      );
      assertEquals(await ready, true);
      assertEquals(membership(), {
        kind: "assigned",
        taskID: task.id,
        taskDirectory: root.directory,
        rootID: root.id,
      });
      assertEquals(tabs.taskFor(child.id)?.id, task.id);
      tabs.observeSelection(child.id, true);
      assertEquals(tabs.state.sessionID, child.id);
      assertEquals(
        sessionTree(
          replica.partition("local"),
          consumer.state.inbox.tasks,
          child.directory,
        )
          .find((group) => group.id === task.id)?.rows.map((row) =>
            row.session.id
          ),
        [child.id],
      );
      stores.tasks.rename(task.id, "Renamed foreign task");
      await tick();
      assertEquals(membership()?.kind, "assigned");
      assertEquals(tabs.taskFor(child.id)?.id, task.id);
      assertEquals(consumer.state.inbox.tasks[0].name, "Renamed foreign task");
      index.upsertMetadata({
        ...index.getMetadata(changedID)!,
        parentID: undefined,
      });
      await tick();
      assertEquals(membership()?.kind, "unassigned");
      assertEquals(tabs.taskFor(child.id), undefined);
      assertEquals(
        consumer.state.inbox.tasks,
        [],
        "departed inherited tasks must be removed",
      );
      index.upsertMetadata({
        ...index.getMetadata(changedID)!,
        parentID: root.id,
      });
      await tick();
      const inherited = membership();
      await replaceView(root.directory, [child.id]);
      assertEquals(
        consumer.state.inbox.tasks.map((task) => task.id),
        [task.id],
        "ownership does not depend on the presenting checkout",
      );
      assertEquals(membership(), inherited);
      await replaceView("/empty", []);
      assertEquals([...lease.ids()], []);
      assertEquals(replica.get("local", child.id), undefined);
      assertEquals(
        consumer.state.inbox.tasks,
        [],
        "changed views retire their old task projection",
      );
      await replaceView(child.directory, [child.id]);
      assertEquals(membership(), inherited);
      assertEquals(consumer.state.inbox.tasks.map((task) => task.id), [
        task.id,
      ]);
      for (const frame of frames) {
        if (frame.t === "inbox.patch") {
          assertEquals(frame.revision, frame.from + frame.ops.length);
        } else if (frame.t === "index.patch") {
          assertEquals(frame.rev, frame.from! + frame.ops.length);
        }
      }
    } finally {
      stopIndex();
      stop();
      lease.close();
      tabs.stop();
      consumer.stop();
      rpc.close();
      projection.close?.();
      feature.close();
      db.close();
      await Deno.remove(path, { recursive: true });
    }
  });
}
