// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  Harness,
  HarnessSink,
  SessionMetadataPage,
  SessionMetadataPageRequest,
} from "@otk/harness";
import type {
  HydrationScope,
  RequestEvent,
  SessionMetadata,
} from "@otk/protocol";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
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
import {
  activeProjectInventorySettled,
  coveragePlan,
  type HydrationCoverageSource,
  hydrationCoverageSources,
  InboxHydrationCoverage,
} from "../../../core/features/inbox-hydration-coverage.ts";
import {
  type HydrationRecordKey,
  InboxHydration,
} from "../../../core/features/inbox-hydration.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry, InstanceRuntime } from "../../../core/instances.ts";
import {
  RequestCoordinator,
  type RequestRecipient,
} from "../../../core/requests/coordinator.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { bindWorkerHistory } from "../../../core/storage/history-runtime.ts";
import {
  sessionOwnershipReads,
  workerOwnership,
} from "../../../core/storage/ownership-runtime.ts";
import {
  type BackgroundReadSchedule,
  RpcRegistry,
} from "../../../core/ws/registry.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

function manualTurns() {
  const queue = new Set<() => void>();
  let nextScheduled: (() => void) | undefined;
  return {
    pending: () => queue.size,
    waitForScheduled() {
      if (queue.size) return Promise.resolve();
      return new Promise<void>((resolve) => {
        nextScheduled = resolve;
      });
    },
    schedule(step: () => void) {
      queue.add(step);
      nextScheduled?.();
      nextScheduled = undefined;
      return () => {
        queue.delete(step);
      };
    },
    async run() {
      const step = queue.values().next().value;
      if (!step) throw new Error("No scheduled coverage turn");
      queue.delete(step);
      step();
      // Native settlement, publication settlement, and queue cleanup are
      // microtask continuations, not serving turns.
      for (let i = 0; i < 12; i++) await Promise.resolve();
    },
  };
}

function metadata(
  id: string,
  timeUpdated = 2,
  parentID?: string,
): SessionMetadata {
  return {
    id,
    parentID,
    directory: "/checkout",
    projectID: "native",
    title: id,
    timeCreated: 1,
    timeUpdated,
    archived: false,
    status: "idle",
    activityAuthority: "unknown",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

test("roster display slots invalidate the validator on rank-only and alias-only changes", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const user = "alice";
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
    programs: new ProgramStore(db),
  };
  const feature = new InboxFeature(
    stores,
    new IndexStore(),
    user,
    () => Promise.resolve([]),
  );
  const clock = manualTurns();
  feature.configureHydration({
    inventoryComplete: () => true,
    schedule: clock.schedule,
  });
  const scope = { kind: "programsAndProjects" } as const;
  const check = async (validator?: string) => {
    const reply = feature.checkHydration({ scopes: [{ scope, validator }] });
    while (clock.pending()) await clock.run();
    return (await reply).results[0];
  };
  try {
    for (const directory of ["/a", "/a-alias", "/b"]) {
      stores.projects.add(user, directory);
    }
    const order = feature.projectOrder.store;
    const a = order.alias(user, "/a")!, b = order.alias(user, "/b")!;
    order.attach(user, "/a-alias", a);
    const program = stores.programs.create(user, "Program");
    stores.programs.assign(user, a, program);

    await check(); // Build the initial projection on owned manual turns.
    const initial = await check();
    assert(initial.kind === "changed");
    const slots = (result: typeof initial) =>
      JSON.parse(JSON.stringify(result.page.rows)).flatMap(
        (row: typeof initial.page.rows[number]) =>
          row.kind === "project" ? [[row.id, row.value.displaySlot]] : [],
      );
    assertEquals(slots(initial), [
      ["/a", { id: a, rank: 0, ordinal: 0 }],
      ["/a-alias", { id: a, rank: 0, ordinal: 1 }],
      ["/b", { id: b, rank: 1, ordinal: 0 }],
    ]);
    assertEquals(await check(initial.page.validator), {
      kind: "unchanged",
      scope,
    });

    feature.projectOrder.move(user, { id: b, before: a });
    const ranked = await check(initial.page.validator);
    assert(ranked.kind === "changed");
    assertEquals(slots(ranked), [
      ["/a", { id: a, rank: 1, ordinal: 0 }],
      ["/a-alias", { id: a, rank: 1, ordinal: 1 }],
      ["/b", { id: b, rank: 0, ordinal: 0 }],
    ]);
    assert(ranked.page.validator !== initial.page.validator);

    order.reroot(user, a, "/a-alias");
    const aliases = await check(ranked.page.validator);
    assert(aliases.kind === "changed");
    assertEquals(slots(aliases), [
      ["/a", { id: a, rank: 1, ordinal: 1 }],
      ["/a-alias", { id: a, rank: 1, ordinal: 0 }],
      ["/b", { id: b, rank: 0, ordinal: 0 }],
    ]);
    assert(aliases.page.validator !== ranked.page.validator);
    assertEquals(await check(aliases.page.validator), {
      kind: "unchanged",
      scope,
    });
  } finally {
    feature.close();
    db.close();
  }
});

function fakeSource() {
  const calls: SessionMetadataPageRequest[] = [];
  const published: string[][] = [];
  const pages: SessionMetadataPage[] = [];
  const source: HydrationCoverageSource = {
    id: "host",
    generation: "1",
    signal: new AbortController().signal,
    current: () => true,
    read(input) {
      calls.push(input);
      return Promise.resolve(pages.shift()!);
    },
    cut: () => ({
      publish({ rows }) {
        const ids = rows.map(({ id }) => id);
        published.push(ids);
        return ids;
      },
      close() {},
    }),
  };
  return { calls, published, pages, source };
}

function metadataHarness(
  read: NonNullable<Harness["core"]["listSessionMetadata"]> = () =>
    Promise.resolve({ coverage: "proven", rows: [] }),
): Harness {
  return {
    core: {
      kind: "test",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      listSessionMetadata: read,
    },
    capabilities: {},
  } as unknown as Harness;
}

const recent = { kind: "recentSessions", project: "/checkout", n: 2 } as const;
const directory = { kind: "directory", directory: recent.project } as const;

// The manual-turn tests exercise coverage semantics independently of admission.
const admitImmediately: BackgroundReadSchedule = (owner, _method, _key, read) =>
  read(owner.signal);

test("Inbox coverage yields background admission to reserved reads and survives the first requester", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    requestsMigrations,
  ], { busyms: 5000 });
  const clock = manualTurns();
  const rpc = new RpcRegistry(metadataHarness(), db);
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    new IndexStore(),
    "alice",
    () => Promise.resolve([]),
  );
  const edges: string[] = [];
  const sourceLife = new AbortController();
  const first = Promise.withResolvers<SessionMetadataPage>();
  const second = Promise.withResolvers<SessionMetadataPage>();
  const page1 = Promise.withResolvers<void>();
  const page2 = Promise.withResolvers<AbortSignal>();
  const latePage: SessionMetadataPage = {
    coverage: "proven",
    rows: [metadata("retired")],
  };
  const source: HydrationCoverageSource = {
    id: "host",
    generation: "1",
    signal: sourceLife.signal,
    current: () => !sourceLife.signal.aborted,
    read({ cursor }, signal) {
      edges.push(`read:${cursor ?? "first"}`);
      if (cursor === undefined) {
        page1.resolve();
        return first.promise;
      }
      page2.resolve(signal);
      return second.promise;
    },
    cut: () => ({
      publish() {
        edges.push("publish");
        return [];
      },
      close() {
        edges.push("close-cut");
      },
    }),
  };
  feature.configureHydration({
    inventoryComplete: () => true,
    schedule: clock.schedule,
    coverage: {
      sources: {
        directory: () => source,
        session: () => undefined,
        close() {},
      },
      scheduleBackground: coordinator.scheduleBackground.bind(coordinator),
    },
  });
  feature.register(rpc);

  const body = new Map(
    ["current-held", "attention-held", "current-next", "attention-next"].map(
      (id) =>
        [id, {
          queued: Promise.withResolvers<void>(),
          entered: Promise.withResolvers<void>(),
          release: Promise.withResolvers<void>(),
        }] as const,
    ),
  );
  const fetchIdentity = rpc.fetchIdentity.bind(rpc);
  rpc.fetchIdentity = (id) => {
    body.get(id)?.queued.resolve();
    return fetchIdentity(id);
  };
  rpc.attentionKinds = (id) =>
    id.startsWith("attention-") ? ["permission"] : [];
  rpc.register("session.messages", {
    params: (p) => ({ sessionID: String(p.sessionID) }),
    execution: readExecution(({ sessionID }) => ({ sessionID })),
    async handler(_ctx, { sessionID }) {
      edges.push(sessionID);
      const held = body.get(sessionID)!;
      held.entered.resolve();
      await held.release.promise;
      return {
        kind: "superseded",
        owner: { sessionID },
        version: { generation: 1, revision: 1 },
        load: {
          id: sessionID,
          scope: { kind: "session-messages", sessionID },
          boundary: { kind: "page", limit: 1 },
          generation: "1",
          revision: 1,
          state: "complete",
        },
      };
    },
  });

  const events: RequestEvent[] = [];
  const probeLife = new AbortController();
  const probeResult = Promise.withResolvers<RequestEvent>();
  const probePeer: RequestRecipient = {
    lease: { id: "probe", signal: probeLife.signal, defer() {} },
    send(event) {
      events.push(event);
      if (event.t === "request.result" || event.t === "request.rejected") {
        probeResult.resolve(event);
      }
    },
  };
  const clientID = crypto.randomUUID();
  const request = (
    recipient: RequestRecipient,
    method: string,
    params: unknown,
  ) =>
    coordinator.accept("alice", {
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window: coordinator.window().id,
      },
      method,
      params,
    }, recipient);
  const message = (id: string) =>
    request(
      {
        lease: {
          id,
          signal: new AbortController().signal,
          defer() {},
          view: () => ({
            epoch: 1,
            selected: id.startsWith("current-") ? id : undefined,
            crumbs: [],
            rows: [],
          }),
        },
        send: (event) => events.push(event),
      },
      "session.messages",
      { sessionID: id },
    );

  const background = Promise.withResolvers<void>();
  const releaseBackground = Promise.withResolvers<void>();
  const backgroundLife = new AbortController();
  // Enqueued after coordinator's pump timer. Check the edge, not elapsed time.
  const afterAdmissionTurn = () =>
    new Promise<void>((resolve) => setTimeout(resolve, 0));
  try {
    await coordinator.start();
    for (const id of ["current-held", "attention-held"]) {
      await message(id);
      await bounded(id, body.get(id)!.entered.promise);
    }
    await request(probePeer, "hydration.check", {
      scopes: [{ scope: recent }],
    });
    await bounded("first probe holds the slot", clock.waitForScheduled());
    await clock.run(); // Queue coverage while the probe still holds background.
    await afterAdmissionTurn();
    assertEquals(edges, ["current-held", "attention-held"]);
    for (const id of ["current-next", "attention-next"]) {
      await message(id);
      await bounded(id, body.get(id)!.queued.promise);
    }
    await clock.run(); // Reply without waiting for the coverage page.
    const reply = await bounded("first probe reply", probeResult.promise);
    assert(reply.t === "request.result" && reply.outcome.ok);
    assertEquals(reply.outcome.result, {
      results: [{ scope: recent, kind: "unconfirmed" }],
    });
    probeLife.abort();
    coordinator.detach(probePeer);
    for (const lane of ["current", "attention"]) {
      body.get(`${lane}-held`)!.release.resolve();
      await bounded(lane, body.get(`${lane}-next`)!.entered.promise);
    }
    await bounded("first native page", page1.promise);
    const beforePublish = [
      "current-held",
      "attention-held",
      "current-next",
      "attention-next",
      "read:first",
    ];
    assertEquals(edges, beforePublish);
    assertEquals(clock.pending(), 0);

    const interleaved = coordinator.scheduleBackground(
      { id: "other-background", signal: backgroundLife.signal },
      "fixture",
      "between-pages",
      () => {
        edges.push("other-background");
        background.resolve();
        return releaseBackground.promise;
      },
    );
    void interleaved.catch(() => {});
    first.resolve({ coverage: "unproven", rows: [], cursor: "next" });
    await bounded("permit released before publication", background.promise);
    await bounded("first publication turn", clock.waitForScheduled());
    const interleave = [...beforePublish, "other-background"];
    assertEquals(edges, interleave);
    await clock.run(); // Publish while other background work holds the permit.
    await clock.run(); // Submit the continuation, without starting another page.
    await afterAdmissionTurn();
    const published = [...interleave, "publish", "close-cut"];
    assertEquals(edges, published);
    edges.push("release-other-background");
    releaseBackground.resolve();
    await interleaved;
    const admitted = await bounded("second native page", page2.promise);
    assertEquals(edges, [
      ...published,
      "release-other-background",
      "read:next",
    ]);
    assertEquals(admitted.aborted, false);

    sourceLife.abort();
    assertEquals(admitted.aborted, true);
    second.resolve(latePage);
    for (const held of body.values()) held.release.resolve();
    await bounded("join retired page", coordinator.idle());
    assertEquals(clock.pending(), 0);
    assertEquals(edges.slice(published.length), [
      "release-other-background",
      "read:next",
      "close-cut",
    ]);
    assertEquals(events.filter((event) => event.t === "request.rejected"), []);
  } finally {
    feature.close();
    releaseBackground.resolve();
    for (const held of body.values()) held.release.resolve();
    first.resolve(latePage);
    second.resolve(latePage);
    await coordinator.stop();
    db.close();
  }
});

test("Inbox coverage yields between read and publication, and only terminal proof allows an empty page", async () => {
  const clock = manualTurns();
  const { calls, published, pages, source } = fakeSource();
  pages.push({ coverage: "unproven", cursor: "next", rows: [] }, {
    coverage: "proven",
    rows: [],
  });
  const coverage = new InboxHydrationCoverage(
    () => coveragePlan(1, [{ source, selector: directory }]),
    clock.schedule,
    2,
    admitImmediately,
  );
  const hydration = new InboxHydration({
    rows: () => ([] as HydrationRecordKey[]).values(),
    record: () => undefined,
    authority: () => "current",
    demand: (scope) =>
      scope.kind === "recentSessions" ? coverage.demand(scope) : undefined,
    cut: () => ({
      inbox: { generation: "1", revision: 1 },
      indexRevision: 0,
      summary: 0,
    }),
    schedule: clock.schedule,
    sliceRows: 2,
  });
  const probe = (validator?: string) =>
    hydration.check({ scopes: [{ scope: recent, validator }] });
  const unconfirmed = [{ scope: recent, kind: "unconfirmed" as const }];
  try {
    assertEquals((await probe()).results, unconfirmed);
    assertEquals(calls.length, 0);
    await clock.run(); // First adapter page, no publication yet.
    assertEquals(calls, [{ scope: directory, limit: 2 }]);
    assertEquals(published, []);
    await clock.run(); // Partial page publishes; no continuation read in this turn.
    assertEquals(published, [[]]);
    assertEquals(calls.length, 1);
    assertEquals((await probe()).results, unconfirmed);
    await clock.run();
    assertEquals(calls[1], { scope: directory, limit: 2, cursor: "next" });
    assertEquals((await probe()).results, unconfirmed);
    await clock.run();
    assertEquals((await probe()).results, unconfirmed); // Coverage, but no rebuilt validator yet.
    await clock.run();
    const [result] = (await probe()).results;
    assert(result.kind === "changed");
    assertEquals(result.page.rows, []);
    assertEquals((await probe(result.page.validator)).results, [{
      scope: recent,
      kind: "unchanged",
    }]);
    assertEquals(calls.length, 2);
    assertEquals(clock.pending(), 0);
  } finally {
    hydration.close();
    coverage.close();
  }
});

test("Inbox task coverage walks exact roots and recursive native children after a cursor retry", async () => {
  const clock = manualTurns();
  const { calls, published, pages, source } = fakeSource();
  const task = { kind: "taskSessions", task: "task" } as const;
  const root = { kind: "session", sessionID: "root" } as const;
  const children = (
    parentID: string,
  ) => ({ kind: "children", parentID } as const);
  const coverage = new InboxHydrationCoverage(
    () =>
      coveragePlan(1, [
        { source, selector: root },
        { source, selector: children("root") },
      ]),
    clock.schedule,
    1,
    admitImmediately,
  );
  try {
    const child = { ...metadata("child", 3, "root"), directory: "/moved" };
    pages.push(
      { coverage: "proven", rows: [metadata("root")] },
      { coverage: "unproven", cursor: "lost", rows: [child] },
      { coverage: "unproven", rows: [] },
    );
    assertEquals(coverage.demand(task)(), false);
    while (clock.pending()) await clock.run();
    assertEquals(calls.map(({ scope, cursor }) => [scope, cursor]), [
      [root, undefined],
      [children("root"), undefined],
      [children("root"), "lost"],
    ]);
    assertEquals(published, [["root"], ["child"]]);
    assertEquals(clock.pending(), 0);

    pages.push(
      { coverage: "proven", rows: [metadata("root")] },
      { coverage: "proven", rows: [child] },
      { coverage: "proven", rows: [metadata("grandchild", 4, "child")] },
      { coverage: "proven", rows: [] },
    );
    assertEquals(coverage.demand(task)(), false);
    while (clock.pending()) await clock.run();
    assertEquals(calls.slice(3).map(({ scope, cursor }) => [scope, cursor]), [
      [root, undefined],
      [children("root"), undefined],
      [children("child"), undefined],
      [children("grandchild"), undefined],
    ]);
    assertEquals(coverage.demand(task)(), true);
  } finally {
    coverage.close();
  }
});

test("Inbox coverage cancels stale publications and never converts an in-flight loss into a gone reply", async () => {
  const clock = manualTurns();
  const { calls, published, pages, source } = fakeSource();
  let planStamp = 1;
  let available = true;
  const coverage = new InboxHydrationCoverage(
    () =>
      available
        ? coveragePlan(planStamp, [{ source, selector: directory }])
        : undefined,
    clock.schedule,
    2,
    admitImmediately,
  );
  const hydration = new InboxHydration({
    rows: () => ([] as HydrationRecordKey[]).values(),
    record: () => undefined,
    authority: () => "gone",
    demand: (scope) =>
      scope.kind === "recentSessions" ? coverage.demand(scope) : undefined,
    cut: () => ({
      inbox: { generation: "1", revision: 1 },
      indexRevision: 0,
      summary: 0,
    }),
    schedule: clock.schedule,
    sliceRows: 2,
  });
  try {
    pages.push({ coverage: "proven", rows: [metadata("retired")] });
    const started = coverage.demand(recent);
    await clock.run();
    planStamp++;
    coverage.reconcile();
    assertEquals(clock.pending(), 0);
    assertEquals(started(), false);
    pages.push({ coverage: "proven", rows: [] });
    assertEquals(coverage.demand(recent)(), false);
    // The canceled publication has left the schedule, but its cut and worker
    // turn must settle before the replacement read can be scheduled.
    await clock.waitForScheduled();
    while (clock.pending()) await clock.run();
    assertEquals(calls.length, 2);
    assertEquals(published, [[]]);
    assertEquals(
      (await hydration.check({ scopes: [{ scope: recent }] })).results,
      [{ scope: recent, kind: "unconfirmed" }],
    );
    await clock.run();
    assertEquals(
      (await hydration.check({ scopes: [{ scope: recent }] })).results,
      [{ scope: recent, kind: "gone" }],
    );

    const pinned = coverage.demand(recent);
    assert(pinned());
    const inFlight = hydration.check(
      { scopes: [{ scope: recent }] },
      undefined,
      { defer: true },
    );
    available = false;
    coverage.reconcile();
    await clock.run();
    assertEquals(pinned(), false);
    assertEquals((await inFlight).results, [{
      scope: recent,
      kind: "unconfirmed",
    }]);
    assertEquals(clock.pending(), 0);
  } finally {
    hydration.close();
    coverage.close();
  }
});

test("Inbox coverage publishes through instance admission without replacing live activity or recreating removals", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const index = new IndexStore();
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(ownership, "host");
  const harness = metadataHarness();
  const host = new InstanceRuntime({ id: "host", kind: "test" }, harness);
  const other = new InstanceRuntime({ id: "other", kind: "test" }, harness);
  const ports = hydrationCoverageSources(
    index,
    ownership,
    () => host,
    () => host,
  );
  try {
    await host.start({} as HarnessSink);
    host.connectionState = "connected";
    const live = index.scoped(ownership.scope(host.publication()));
    index.scoped(ownership.scope(other.publication())).upsert(
      metadata("foreign"),
    );
    live.upsert({ ...metadata("equal"), title: "live tie" });
    live.upsert({
      ...metadata("busy"),
      status: "busy",
      activityAuthority: "current",
    });
    live.upsert(metadata("deleted"));
    const source = ports.directory("host")!;
    assert(source);
    const cut = source.cut();
    try {
      live.upsert({ ...metadata("race", 3), title: "arrived after capture" });
      live.upsert(metadata("removed-during-page"));
      live.remove("removed-during-page");
      live.applyDigest({
        id: "deleted",
        revision: 1,
        summary: { state: "ready", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: { at: 4, how: "provider" },
      });
      const rev = index.rev;
      cut.publish(
        {
          coverage: "proven",
          rows: [
            metadata("equal"),
            metadata("busy", 5),
            metadata("race", 5),
            metadata("removed-during-page", 5),
            metadata("deleted", 5),
            metadata("foreign", 5),
            metadata("cold"),
            { ...metadata("out-of-scope"), directory: "/elsewhere" },
          ],
        },
        directory,
        source.current,
      );
      assertEquals(index.rev - rev, 2);
      assertEquals(index.getMetadata("equal")?.title, "live tie");
      assertEquals(index.getMetadata("race")?.title, "arrived after capture");
      assertEquals(index.getMetadata("busy")?.timeUpdated, 5);
      assertEquals(index.getMetadata("busy")?.status, "busy");
      assertEquals(index.getMetadata("busy")?.activityAuthority, "current");
      assertEquals(index.getMetadata("deleted")?.deleted, {
        at: 4,
        how: "provider",
      });
      assertEquals(index.getMetadata("foreign")?.owner, "other");
      assertEquals(index.getMetadata("cold")?.owner, "host");
      for (const id of ["removed-during-page", "out-of-scope"]) {
        assertEquals(index.snapshotEntry(id), undefined);
      }
    } finally {
      cut.close();
    }
  } finally {
    ports.close();
    await host.stop();
    await other.stop();
    db.close();
  }
});

test("Inbox coverage joins index installation after the real owner acknowledges a cold row", async function joinCoveragePublication() {
  const index = new IndexStore();
  const store = await openApplicationDurableStore({
    statePath: await tempDir("hydration-publication-"),
    busyms: 0,
    reads: (queries) => ({
      finishes: new Finishes(queries),
      ownership: sessionOwnershipReads(queries),
    }),
  });
  const ownership = workerOwnership(store, () => {});
  const releaseHistory = bindWorkerHistory(
    index,
    store,
    ownership,
    store.read.finishes,
  );
  const host = new InstanceRuntime(
    { id: "host", kind: "test" },
    metadataHarness(),
  );
  const ports = hydrationCoverageSources(
    index,
    ownership,
    () => host,
    () => host,
  );
  const reachedRank = Promise.withResolvers<void>();
  const releaseRank = Promise.withResolvers<boolean>();
  let ranked = false;
  index.bindDirectoryAdmission(() => ({
    current: () => true,
    committed: () => ranked,
    admit() {
      reachedRank.resolve();
      return releaseRank.promise;
    },
  }));
  try {
    await host.start({} as HarnessSink);
    host.connectionState = "connected";
    const source = ports.directory("host")!;
    const cut = source.cut();
    const row = metadata("tstv1-coverage-cold");
    let joined = false;
    const published = Promise.resolve(
      cut.publish(
        { coverage: "proven", rows: [row] },
        directory,
        source.current,
      ),
    ).then((ids) => {
      joined = true;
      return ids;
    }).finally(() => cut.close());
    void published.catch(() => {});
    try {
      await bounded(
        "cold coverage reached rank admission",
        reachedRank.promise,
      );
      assertEquals(ownership.get(row.id), "host");
      assertEquals(index.snapshotEntry(row.id), undefined);
      assertEquals(joined, false);
      ranked = true;
      releaseRank.resolve(true);
      assertEquals(await published, [row.id]);
      assertEquals(index.getMetadata(row.id)?.directory, row.directory);
    } finally {
      releaseRank.resolve(false);
      await Promise.allSettled([published]);
    }
  } finally {
    ports.close();
    await host.stop();
    releaseHistory();
    await store.close();
  }
});

test("Inbox coverage can re-admit a pure eviction on a fresh cut, but not a retained tombstone", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  const host = new InstanceRuntime(
    { id: "host", kind: "test" },
    metadataHarness(() =>
      Promise.resolve({
        coverage: "proven",
        rows: [
          metadata("evicted", 5),
          metadata("deleted", 5),
          metadata("restored", 5),
        ],
      })
    ),
  );
  const ports = hydrationCoverageSources(index, owners, () => host, () => host);
  try {
    await host.start({} as HarnessSink);
    host.connectionState = "connected";
    const live = index.scoped(owners.scope(host.publication()));
    live.upsert(metadata("evicted"));
    live.upsert(metadata("deleted"));
    live.applyDigest({
      id: "deleted",
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 4, how: "provider" },
    });
    const source = ports.directory("host")!;
    const older = source.cut();
    try {
      live.remove("evicted");
      live.upsert(metadata("restored"));
      live.remove("restored");
      live.upsert({ ...metadata("restored", 6), title: "Live again" });
      const page = await source.read(
        { scope: directory, limit: 3 },
        source.signal,
      );
      older.publish(page, directory, source.current);
      assertEquals(index.snapshotEntry("evicted"), undefined);
      assertEquals(index.getMetadata("restored")?.title, "Live again");
    } finally {
      older.close();
    }
    const fresh = source.cut();
    try {
      const page = await source.read(
        { scope: directory, limit: 3 },
        source.signal,
      );
      fresh.publish(page, directory, source.current);
      assertEquals(index.getMetadata("evicted")?.timeUpdated, 5);
      assertEquals(index.getMetadata("evicted")?.owner, "host");
      assertEquals(index.getMetadata("deleted")?.deleted, {
        at: 4,
        how: "provider",
      });
      assertEquals(index.getMetadata("deleted")?.timeUpdated, 2);
    } finally {
      fresh.close();
    }
  } finally {
    ports.close();
    await host.stop();
    db.close();
  }
});

test("Inbox waits for attaching project inventory without holding known local tasks or waiting for dormant sources", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const calls: [string, SessionMetadataPageRequest["scope"]][] = [];
  function harness(id: string) {
    return metadataHarness(({ scope }) => {
      calls.push([id, scope]);
      return Promise.resolve({
        coverage: "proven",
        rows: id === "host" && scope?.kind !== "children"
          ? [metadata("root")]
          : [],
      });
    });
  }
  const instances = new InstanceRegistry(
    { id: "host", kind: "test" },
    harness("host"),
  );
  const attaching = instances.add(
    { id: "attaching", kind: "test" },
    harness("attaching"),
  );
  attaching.container = { status: "starting" }; // Recorded profile, before attach.
  const dormant = instances.add(
    { id: "dormant", kind: "test" },
    harness("dormant"),
  );
  dormant.container = { status: "stopped" };
  const unavailable = instances.add(
    { id: "unavailable", kind: "test" },
    harness("unavailable"),
  );
  unavailable.container = { status: "needs-recovery" };
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(owners, "host");
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const clock = manualTurns();
  feature.configureHydration({
    inventoryComplete: () => activeProjectInventorySettled(instances),
    schedule: clock.schedule,
    coverage: {
      sources: hydrationCoverageSources(
        index,
        owners,
        (id) => instances.get(id),
        () => instances.default,
      ),
      scheduleBackground: admitImmediately,
    },
  });
  const check = async (...scopes: HydrationScope[]) => {
    const reply = feature.checkHydration({
      scopes: scopes.map((scope) => ({ scope })),
    });
    while (clock.pending()) await clock.run();
    return (await reply).results;
  };
  try {
    const host = instances.default;
    await host.start({} as HarnessSink);
    host.connectionState = "connected";
    host.inventoryComplete();
    stores.projects.add("alice", directory.directory);
    const task = stores.tasks.create(directory.directory, "Task", ["root"]);
    const taskScope = { kind: "taskSessions", task: task.id } as const;
    const known = {
      kind: "projectTasks",
      project: directory.directory,
    } as const;
    const missing = { kind: "projectTasks", project: "/missing" } as const;
    const missingPage = {
      kind: "tasksPage",
      project: missing.project,
      size: 2,
    } as const;
    const roster = { kind: "programsAndProjects" } as const;
    const probes = [recent, roster, missing, missingPage, known, taskScope];
    assertEquals(
      (await check(...probes)).map(({ kind }) => kind),
      probes.map(() => "unconfirmed"),
    );
    const [
      pending,
      rosterPending,
      missingPending,
      pagePending,
      localResult,
      taskResult,
    ] = await check(...probes);
    assertEquals(pending, { kind: "unconfirmed", scope: recent });
    assertEquals(rosterPending, { kind: "unconfirmed", scope: roster });
    assertEquals(missingPending, { kind: "unconfirmed", scope: missing });
    assertEquals(pagePending, { kind: "unconfirmed", scope: missingPage });
    assert(localResult.kind === "changed");
    assertEquals(localResult.page.rows.map(({ id }) => id), [task.id]);
    assert(taskResult.kind === "changed");
    assertEquals(taskResult.page.rows.map(({ id }) => id), ["root"]);
    const taskReads: typeof calls = [
      ["host", { kind: "session", sessionID: "root" }],
      ["host", { kind: "children", parentID: "root" }],
    ];
    assertEquals(calls, taskReads);

    await attaching.start({} as HarnessSink);
    attaching.connectionState = "connected";
    attaching.container = { status: "running" };
    index.projectSeeds([{
      directory: directory.directory,
      hasSessions: false,
      sessionCount: 0,
      lastActivity: 0,
      authority: "current",
    }], "attaching");
    assertEquals(await check(recent), [{ kind: "unconfirmed", scope: recent }]);
    assertEquals(calls, taskReads);
    attaching.inventoryComplete();
    assertEquals(await check(recent), [{ kind: "unconfirmed", scope: recent }]);
    const [proven, rosterResult, absent, absentPage] = await check(
      recent,
      roster,
      missing,
      missingPage,
    );
    assert(proven.kind === "changed");
    assertEquals(
      proven.page.rows.filter(({ kind }) => kind === "session").map(({ id }) =>
        id
      ),
      ["root"],
    );
    assert(rosterResult.kind === "changed");
    assertEquals(rosterResult.page.rows.map(({ id }) => id), [
      directory.directory,
    ]);
    assertEquals(absent, { kind: "gone", scope: missing });
    assertEquals(absentPage, { kind: "gone", scope: missingPage });
    const completeReads: typeof calls = [
      ...taskReads,
      ["attaching", directory],
      ["host", directory],
    ];
    assertEquals(calls, completeReads);

    attaching.container = { status: "stopped" };
    assertEquals(await check(recent), [{ kind: "unconfirmed", scope: recent }]);
    assertEquals(calls, completeReads);
  } finally {
    feature.close();
    for (const owner of instances.values()) await owner.stop();
    db.close();
  }
});
