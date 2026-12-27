// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import type { Harness } from "@otk/harness";
import {
  belongsToSession,
  type IndexEntry,
  type PermissionActivityPage,
  type PermissionRequest,
  type PermissionsCapability,
  type RequestEvent,
  type ViewLease,
} from "@otk/protocol";
import {
  approvalsPayloadSignature,
  PermissionFeature,
} from "../../../core/features/approvals.ts";
import {
  IndexStore,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { register as registerPermissions } from "../../../core/features/permissions.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestHandles } from "../../../core/features/request-handles.ts";
import { fixture } from "../../support/config.ts";
import { waitFor } from "../../support/opencode.ts";
import { cfg } from "./support.ts";
const backend = (permissions: PermissionsCapability): Harness => ({
  core: {
    kind: "test",
    version: "1",
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    subscriptions() {},
    identities: (ids) =>
      Promise.resolve(
        ids.filter((id) =>
          [
            "tstv1-root",
            "tstv1-child",
            "tstv1-other",
            "tstv1-cycle-a",
            "tstv1-cycle-b",
          ].includes(id)
        ).map((id) => ({ id, directory: "/owned" })),
      ),
    getSession: (id) =>
      [
          "tstv1-root",
          "tstv1-child",
          "tstv1-other",
          "tstv1-cycle-a",
          "tstv1-cycle-b",
        ].includes(id)
        ? Promise.resolve({
          id,
          directory: "/owned",
          projectID: "p",
          title: id,
          archived: false,
          time: { created: 1, updated: 1 },
        })
        : Promise.reject(new Error("Unknown session")),
    listChildren: () => Promise.resolve([]),
    listSessions: () =>
      Promise.resolve({ items: [], older: null, generation: "fixture" }),
    listMessages: (id) => Promise.resolve(fixturePage(id)),
    createSession: () =>
      Promise.reject(new Error("Not part of the approval fixture")),
  },
  capabilities: { permissions },
});

const entry = (id: string, parentID?: string): IndexEntry => ({
  id,
  parentID,
  directory: "/owned",
  projectID: "p",
  title: id,
  timeCreated: 1,
  timeUpdated: 1,
  archived: false,
  status: "busy",
  digest: { state: "digesting", revision: 0, turns: {} },
  attention: {
    permissions: parentID ? 1 : 0,
    childPermissions: parentID ? 0 : 1,
    questions: 0,
    childQuestions: 0,
  },
});
const request = (id: string, sessionID = "tstv1-child"): PermissionRequest => ({
  id,
  sessionID,
  kind: "bash",
  title: "bash",
  patterns: ["printf exact"],
  alwaysPatterns: ["printf *"],
  options: standardPermissionOptions,
  time: 1,
  detail: { kind: "bash", command: "printf exact" },
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test("permission preview reads the placed native project without borrowing Host policy", async () => {
  const db = new OtkDb(await fixture(), [
    permissionMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const store = new PermissionStore(db);
  const directory = "/owned";
  const reads: string[] = [];
  function harness(projectID: string): Harness {
    const instance = backend({
      listPermissions: () => Promise.resolve([]),
      replyPermission: () => Promise.resolve(),
    });
    return {
      ...instance,
      capabilities: {
        ...instance.capabilities,
        projectEdit: {
          read: (directory) => {
            reads.push(projectID);
            return Promise.resolve({
              directory,
              projectID,
              values: { name: "", color: "", icon: "", startScript: "" },
              fields: [],
              colors: [],
              hints: [],
            });
          },
          prepare: () => Promise.reject(new Error("Read-only fixture")),
        },
      },
    };
  }
  const host = harness("host-project"),
    container = harness("container-project");
  const instances = new InstanceRegistry(
    { id: "host", kind: "test" },
    host,
    undefined,
    true,
  );
  const peer = instances.add({ id: "container", kind: "test" }, container);
  instances.default.connectionState = "connected";
  peer.container = { status: "running" };
  peer.connectionState = "connected";
  let placement = "host";
  const approvals = new PermissionFeature(
    store,
    new IndexStore(),
    undefined,
    instances,
  );
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
    { resolve: () => placement },
  );
  approvals.register(rpc);
  try {
    store.setProject("host", "host-project", true);
    store.setProject("host", "container-project", true);
    store.setProject("container", "container-project", false);
    assertEquals(await rpc.dispatch("permission.preview", { directory }), {
      ready: true,
      effective: true,
      projectEnabled: true,
    });
    assertEquals(
      await rpc.dispatch("permission.preview", {
        directory,
        instance: "container",
      }),
      { ready: true, effective: false, projectEnabled: false },
    );
    peer.container = { status: "stopped" };
    placement = "container";
    const unresolved = await rpc.dispatch("permission.preview", {
      directory,
    }) as {
      ready: boolean;
      effective: boolean;
      projectEnabled: boolean | null;
    };
    assertEquals(unresolved.ready, false);
    assertEquals(unresolved.effective, false);
    assertEquals(unresolved.projectEnabled, null);
    assertEquals(reads, ["host-project", "container-project"]);
  } finally {
    approvals.close();
    await db.close();
  }
});

test("approval attention distinguishes inherited auto policy waiting from a human ask", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const root = "tstv1-root", helper = "tstv1-child";
  index.upsert(entry(root));
  index.upsert(entry(helper, root));
  store.setAuto(root, true);
  const approvals = new PermissionFeature(
    store,
    index,
    backend({
      listPermissions: () => Promise.resolve([]),
      replyPermission: () => Promise.resolve(),
    }).capabilities.permissions,
  );
  try {
    approvals.connection("connecting");
    assertEquals(approvals.attention(helper), "automatic-waiting");
    approvals.connection("connected");
    assertEquals(approvals.attention(helper), "automatic-eligible");
    store.setAuto(helper, false);
    assertEquals(approvals.attention(helper), "human");
    approvals.connection("reconnecting");
    assertEquals(approvals.attention(helper), "human");
  } finally {
    approvals.close();
    await db.close();
  }
});

test("permissions v3 upgrades project choices to host alone without rewriting activity", async () => {
  const root = await fixture();
  const legacy = new OtkDb(root, [{
    ...permissionMigrations,
    migrations: permissionMigrations.migrations.slice(0, 3),
  }], { busyms: 5000 });
  legacy.connection.exec(`
    INSERT INTO permission_project VALUES ('p',1), ('off',0);
    INSERT INTO permission_auto VALUES ('tstv1-root');
    INSERT INTO permission_ask VALUES ('tstv1-other');
    INSERT INTO permission_activity(session,request_id,request,reply,source,owner,time,outcome,rule) VALUES
      ('tstv1-root','same','{}','once','auto','tstv1-root',1,'confirmed',NULL),
      ('tstv1-other','same','{}','once','auto',NULL,2,'started','{"scope":"project","id":"p","enabled":true}');
    INSERT INTO permission_activity_family VALUES ('tstv1-root',1),('tstv1-other',2);
  `);
  const tables = [
    "permission_auto",
    "permission_ask",
    "permission_activity",
    "permission_activity_family",
  ];
  const read = (db: OtkDb) =>
    tables.map((table) =>
      db.connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    );
  const before = read(legacy);
  await legacy.close();
  const db = new OtkDb(root, [permissionMigrations], { busyms: 5000 });
  try {
    assertEquals(read(db), before);
    assertEquals(
      db.connection.prepare("SELECT * FROM permission_project ORDER BY project")
        .all().map((row) => ({ ...row })),
      [
        { instance: "host", project: "off", enabled: 0 },
        { instance: "host", project: "p", enabled: 1 },
      ],
    );
  } finally {
    await db.close();
  }
});

test("permission activity v5 preserves previous rows, family links, and the ID sequence", async function testPermissionJournalMigration() {
  const root = await fixture();
  const legacy = new OtkDb(root, [{
    ...permissionMigrations,
    migrations: permissionMigrations.migrations.slice(0, 4),
  }], { busyms: 5000 });
  legacy.connection.exec(`
    INSERT INTO permission_activity(id,session,request_id,request,reply,source,owner,message,time,outcome,error,failure,rule) VALUES
      (41,'tstv1-child','same','{}','reject','manual','tstv1-root','keep',1,'failed','error','{}','{}'),
      (90,'tstv1-child','deleted','{}','once','auto',NULL,NULL,2,'confirmed',NULL,NULL,NULL);
    DELETE FROM permission_activity WHERE id=90;
    INSERT INTO permission_activity_family VALUES ('tstv1-root',41);
  `);
  const previous = legacy.connection.prepare(
    "SELECT * FROM permission_activity",
  ).all();
  await legacy.close();
  const db = new OtkDb(root, [permissionMigrations], { busyms: 5000 });
  try {
    assertEquals(
      db.connection.prepare("SELECT * FROM permission_activity").all(),
      previous,
    );
    const store = new PermissionStore(db);
    assertEquals(store.list(["tstv1-root"], undefined, 2)[0]?.id, 41);
    const inserted = db.connection.prepare(
      "INSERT INTO permission_activity(session,request_id,request,reply,source,time,outcome) VALUES('tstv1-child','new','{}','option','manual',3,'started')",
    ).run();
    assertEquals(Number(inserted.lastInsertRowid), 91);
  } finally {
    await db.close();
  }
});

test("an unknown approval kind is dispatched manually and journaled by exact option ID", async function testUnknownManualApproval() {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const sessionID = "tstv1-root", requestID = "manual-unknown";
  const optionId = "opaque-choice";
  const offered = {
    ...request(requestID, sessionID),
    options: [{ id: optionId, label: "Allow once", kind: "vendor.other" }],
  };
  const sent: string[] = [];
  const capability = {
    listPermissions: function listPermissions() {
      return Promise.resolve([offered]);
    },
    replyPermission: function replyPermission(input: { optionId: string }) {
      sent.push(input.optionId);
      return Promise.resolve();
    },
  };
  const feature = new PermissionFeature(store, index, capability);
  const rpc = new RpcRegistry(backend(capability), db);
  feature.register(rpc);
  try {
    index.reset([entry(sessionID)]);
    await feature.reply({ sessionID, requestID, optionId });
    assertEquals(sent, [optionId]);
    const [row] = store.list([sessionID], undefined, 2);
    assertEquals({
      category: row.reply,
      source: row.source,
      outcome: row.outcome,
      optionId: JSON.parse(row.request).optionId,
    }, {
      category: "option",
      source: "manual",
      outcome: "confirmed",
      optionId,
    });
    const page = await rpc.dispatch("permission.activity", {
      sessionID,
    }) as PermissionActivityPage;
    assertEquals(page.entries[0].optionId, optionId);
    assertEquals(page.entries[0].request, offered);
  } finally {
    feature.close();
    await db.close();
  }
});

test("equal native projects and permission IDs keep D90 precedence and independent replies across a reconnect", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [permissionMigrations, sessionOwnersMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  const replied: unknown[][] = [];
  const hostID = "tstv1-host", otherID = "tstv1-other";
  const hostPending = deferred<PermissionRequest[]>();
  const hostEntered = deferred<void>();
  function harness(id: string, projectRoot: string): Harness {
    const instance = backend({
      listPermissions: () => {
        if (id === hostID) {
          hostEntered.resolve();
          return hostPending.promise;
        }
        return Promise.resolve([request("same", id)]);
      },
      replyPermission: (reply) => {
        replied.push([id, reply.requestID, reply.optionId]);
        return Promise.resolve();
      },
    });
    return {
      ...instance,
      capabilities: {
        ...instance.capabilities,
        projectEdit: {
          read: (directory: string) => {
            assertEquals(directory, projectRoot);
            return Promise.resolve({
              directory,
              projectID: "p",
              values: { name: "", color: "", icon: "", startScript: "" },
              fields: [],
              colors: [],
              hints: [],
            });
          },
          prepare: () =>
            Promise.reject(new Error("No native edits in this fixture")),
        },
      },
    };
  }
  const host = harness(hostID, "/host"), other = harness(otherID, "/other");
  const instances = new InstanceRegistry({ id: "host", kind: "test" }, host);
  const peer = instances.add({ id: "other", kind: "test" }, other);
  index.bindProjectOwners(owners, "host");
  const feature = new PermissionFeature(store, index, undefined, instances);
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, owners);
  feature.register(rpc);
  registerPermissions(
    rpc,
    host,
    (input, operation) => feature.reply(input, operation),
    new RequestHandles(instances),
  );
  try {
    owners.scope(instances.default.publication()).claim(hostID);
    owners.scope(peer.publication()).claim(otherID);
    index.upsert({
      ...entry(hostID),
      directory: "/host",
      attention: { ...entry(hostID).attention, permissions: 1 },
    });
    index.upsert({
      ...entry(otherID),
      directory: "/other",
      attention: { ...entry(otherID).attention, permissions: 1 },
    });
    const hostTarget = { directory: "/host", projectID: "p" };
    const otherTarget = {
      directory: "/other",
      projectID: "p",
      instance: "other",
    };
    await rpc.dispatch("permission.project.set", {
      ...hostTarget,
      enabled: true,
      expected: false,
    });
    assertEquals(await rpc.dispatch("permission.project.get", otherTarget), {
      enabled: false,
    });
    assertEquals(feature.decision(otherID), {
      scope: "default",
      enabled: false,
    });
    feature.instanceConnection("host", "connected");
    await hostEntered.promise;
    feature.instanceConnection("host", "reconnecting");
    feature.instanceConnection("other", "connected");
    store.setAuto(otherID, false);
    await rpc.dispatch("permission.project.set", {
      ...otherTarget,
      enabled: true,
      expected: false,
    });
    assertEquals(feature.decision(otherID), {
      scope: "session",
      id: otherID,
      enabled: false,
    });
    assertEquals(replied, []);
    store.setAuto(otherID, null);
    await waitFor(
      () => Promise.resolve(store.confirmed(otherID, "same")),
      Boolean,
    );
    feature.instanceConnection("host", "connected");
    hostPending.resolve([request("same", hostID)]);
    await waitFor(
      () => Promise.resolve(store.confirmed(hostID, "same")),
      Boolean,
    );
    assertEquals(replied, [[otherID, "same", "once"], [
      hostID,
      "same",
      "once",
    ]]);
    for (const id of [hostID, otherID]) {
      const [row] = store.list([id], undefined, 2);
      assertEquals(row.requestID, "same");
      assertEquals(
        row.rule,
        JSON.stringify({ scope: "project", id: "p", enabled: true }),
      );
    }
  } finally {
    hostPending.resolve([]);
    feature.close();
    await db.close();
  }
});

test("approval v2 state upgrades without converting missing choices to explicit asks", async () => {
  const root = await fixture();
  const legacy = new OtkDb(root, [{
    ...permissionMigrations,
    migrations: permissionMigrations.migrations.slice(0, 2),
  }], { busyms: 5000 });
  legacy.connection.prepare("INSERT INTO permission_auto VALUES(?)").run(
    "tstv1-root",
  );
  legacy.connection.prepare(
    "INSERT INTO permission_activity(session,request_id,request,reply,source,owner,time,outcome) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    "tstv1-root",
    "old",
    JSON.stringify(request("old", "tstv1-root")),
    "once",
    "auto",
    "tstv1-root",
    1,
    "confirmed",
  );
  legacy.connection.exec(
    "INSERT INTO permission_activity_family VALUES('tstv1-root',1)",
  );
  await legacy.close();
  const db = new OtkDb(root, [permissionMigrations], { busyms: 5000 });
  const store = new PermissionStore(db);
  const index = new IndexStore();
  const capability = {
    listPermissions: () => Promise.resolve([]),
    replyPermission: () => Promise.resolve(),
  };
  const feature = new PermissionFeature(store, index, capability);
  try {
    index.reset([
      entry("tstv1-root"),
      {
        ...entry("tstv1-helper", "tstv1-root"),
        projectID: "other",
        directory: "/another/checkout",
      },
      entry("tstv1-project"),
      { ...entry("tstv1-other"), projectID: "other" },
      { ...entry("tstv1-global"), projectID: "global" },
      entry("tstv1-orphan", "tstv1-unknown"),
    ]);
    assertEquals(store.policies().session, new Map([["tstv1-root", true]]));
    assertEquals(store.policies().project, new Map());
    assertEquals(
      store.list(["tstv1-root"], undefined, 1)[0].owner,
      "tstv1-root",
    );
    const rpc = new RpcRegistry(backend(capability), db);
    feature.register(rpc);
    const rule = { scope: "project", id: "p", enabled: true } as const;
    const item = request("new", "tstv1-root");
    store.start({
      session: item.sessionID,
      requestID: item.id,
      request: JSON.stringify(item),
      reply: "once",
      source: "auto",
      rule: JSON.stringify(rule),
    });
    const stored = store.list(["tstv1-root"], undefined, 2);
    assertEquals(stored[0].rule, JSON.stringify(rule));
    assert(!Object.hasOwn(stored[1], "rule"));
    const activity = await rpc.dispatch("permission.activity", {
      sessionID: "tstv1-root",
    }) as PermissionActivityPage;
    assertEquals(activity.entries[0].rule, rule);
    assertEquals(activity.entries[1].owner, "tstv1-root");
    assert(!Object.hasOwn(activity.entries[1], "rule"));
    store.setProject("host", "p", true);
    store.setProject("host", "other", false);
    store.setProject("host", "global", true);
    const decision = (id: string) => feature.decision(`tstv1-${id}`);
    assertEquals(decision("helper"), {
      scope: "session",
      id: "tstv1-root",
      enabled: true,
    });
    assertEquals(decision("project"), {
      scope: "project",
      id: "p",
      enabled: true,
    });
    assertEquals(decision("other"), {
      scope: "project",
      id: "other",
      enabled: false,
    });
    for (const id of ["global", "orphan", "unknown"]) {
      assertEquals(decision(id), { scope: "default", enabled: false });
    }
    store.setAuto("tstv1-root", false);
    assertEquals(decision("root"), {
      scope: "session",
      id: "tstv1-root",
      enabled: false,
    });
    assertEquals(decision("helper"), decision("root"));
    store.setAuto("tstv1-root", null);
    assertEquals(decision("root"), decision("project"));
    assertEquals(
      decision("helper"),
      decision("other"),
      "A helper without a session override uses its own project, not the root's",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("permission owner returns terminal rejection for replies it did not dispatch", async () => {
  const db = new OtkDb(await fixture(), [
    permissionMigrations,
    requestsMigrations,
  ], { busyms: 5000 });
  const store = new PermissionStore(db), index = new IndexStore();
  let pending: PermissionRequest[] = [], calls = 0;
  const ack = deferred<void>();
  const capability: PermissionsCapability = {
    listPermissions: () => Promise.resolve(pending),
    replyPermission: () => {
      calls++;
      return ack.promise;
    },
  };
  const feature = new PermissionFeature(store, index, capability);
  const harness = backend(capability), rpc = new RpcRegistry(harness, db);
  registerPermissions(
    rpc,
    harness,
    (input, operation) => feature.reply(input, operation),
  );
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const issue = async (requestID: string, principal = "local") => {
    const events: RequestEvent[] = [];
    await coordinator.accept(principal, {
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      },
      method: "permission.reply",
      params: { sessionID: "tstv1-child", requestID, optionId: "once" },
    }, {
      send: (event) => events.push(event),
      lease: {
        id: crypto.randomUUID(),
        signal: new AbortController().signal,
        defer() {},
      },
    });
    return events;
  };
  const rejected = (events: RequestEvent[]) => {
    const result = events.at(-1);
    assert(result?.t === "request.result", JSON.stringify(events));
    assert(!result.outcome.ok);
    assertEquals(result.outcome.error.code, "permission");
  };
  try {
    const absent = await issue("not-observed");
    await coordinator.idle();
    rejected(absent);
    assertEquals(calls, 0);
    assertEquals(store.list(["tstv1-child"], undefined, 101), []);

    pending = [request("one")];
    const first = await issue("one");
    await waitFor(() => calls, (count) => count === 1);
    // A different principal has an independent coordinator ordering lane, but
    // the permission owner's request reservation still prevents a second reply.
    const duplicate = await issue("one", "another");
    await waitFor(
      () => duplicate.at(-1)?.t,
      (type) => type === "request.result",
    );
    rejected(duplicate);
    ack.resolve();
    await coordinator.idle();
    const completed = first.at(-1);
    assert(completed?.t === "request.result" && completed.outcome.ok);

    const confirmed = await issue("one");
    await coordinator.idle();
    rejected(confirmed);
    assertEquals(calls, 1, "duplicate replies never reach the native backend");

    pending = [request("uncertain")];
    store.start({
      session: "tstv1-child",
      requestID: "uncertain",
      request: JSON.stringify(pending[0]),
      reply: "once",
      source: "manual",
    }, []);
    const uncertain = await issue("uncertain");
    await coordinator.idle();
    const reconciling = uncertain.at(-1);
    assert(reconciling?.t === "request.progress");
    assertEquals(reconciling.progress.phase, "reconciling");
    assertEquals(calls, 1, "an unconfirmed prior dispatch is never retried");

    feature.close();
    const stopped = await issue("uncertain");
    await coordinator.idle();
    rejected(stopped);
    assertEquals(calls, 1);
  } finally {
    ack.resolve();
    feature.close();
    await coordinator.stop();
    await db.close();
  }
});

test("server-owned auto-approve can be turned off and its activity read while the backend is offline", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    }),
    store = new PermissionStore(db),
    index = new IndexStore();
  const capability = {
    listPermissions: () => Promise.resolve([]),
    replyPermission: () => Promise.resolve(),
  };
  const feature = new PermissionFeature(store, index, capability),
    unavailable = backend(capability);
  let lookups = 0;
  unavailable.core.identities = () => {
    lookups++;
    return Promise.reject(new Error("Backend offline"));
  };
  const rpc = new RpcRegistry(unavailable, db);
  feature.register(rpc);
  try {
    index.reset([entry("tstv1-root"), entry("tstv1-child", "tstv1-root")]);
    store.setAuto("tstv1-root", true);
    const item = request("recorded");
    store.finish(
      store.start({
        session: item.sessionID,
        requestID: item.id,
        request: JSON.stringify(item),
        reply: "once",
        source: "auto",
        owner: "tstv1-root",
      }, ["tstv1-root"]),
      { outcome: "confirmed" },
    );
    const results = await Promise.allSettled([
      rpc.dispatch("permission.auto", {
        sessionID: "tstv1-root",
        enabled: false,
      }),
      rpc.dispatch("permission.activity", { sessionID: "tstv1-root" }),
    ]);
    assertEquals(results.map((result) => result.status), [
      "fulfilled",
      "fulfilled",
    ]);
    assertEquals(
      lookups,
      0,
      "OTK-owned policy-off and stored activity cannot depend on a native session lookup",
    );
    assertEquals(store.enabled(), []);
    assert(results[1].status === "fulfilled");
    assertEquals(
      (results[1].value as { entries: unknown[] }).entries.length,
      1,
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("stored root approval choice can be disabled without rehydrating the session", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const capability = {
    listPermissions: () => Promise.resolve([]),
    replyPermission: () => Promise.resolve(),
  };
  const harness = backend(capability);
  const feature = new PermissionFeature(store, index, capability);
  const rpc = new RpcRegistry(harness, db);
  feature.register(rpc);
  try {
    const sessionID = "tstv1-root";
    await rpc.dispatch("permission.auto", { sessionID, enabled: true });
    assertEquals(store.enabled(), [sessionID]);
    index.reset([]);
    assertEquals(index.hierarchy.identity(sessionID), undefined);
    feature.connection("reconnecting");
    harness.core.identities = () =>
      Promise.reject(new Error("Revocation must not look up native metadata"));
    await rpc.dispatch("permission.auto", { sessionID, enabled: false });
    assertEquals(store.policies().session, new Map([[sessionID, false]]));
  } finally {
    feature.close();
    await db.close();
  }
});

test("server session auto-approve rechecks off after held lists, isolates ancestry and serializes automatic/manual replies without browser subscriptions", async () => {
  const root = await fixture(),
    db = new OtkDb(root, [permissionMigrations], { busyms: 5000 }),
    store = new PermissionStore(db),
    index = new IndexStore();
  let closed = false;
  const held = deferred<PermissionRequest[]>(), ack = deferred<void>();
  let hold = true;
  const replies: unknown[] = [];
  const requests = [
    request("one"),
    request("outside", "tstv1-other"),
    request("cycle", "tstv1-cycle-a"),
  ];
  const capability = {
    listPermissions: () => hold ? held.promise : Promise.resolve(requests),
    replyPermission: (input: unknown) => {
      replies.push(input);
      return ack.promise;
    },
  };
  const feature = new PermissionFeature(store, index, capability),
    harness = backend(capability),
    rpc = new RpcRegistry(harness, db);
  feature.register(rpc);
  registerPermissions(rpc, harness, (input) => feature.reply(input));
  try {
    index.reset([
      entry("tstv1-root"),
      entry("tstv1-child", "tstv1-root"),
      entry("tstv1-other"),
      entry("tstv1-cycle-a", "tstv1-cycle-b"),
      entry("tstv1-cycle-b", "tstv1-cycle-a"),
    ]);
    assertEquals(store.enabled(), []);
    assertEquals(feature.owner("tstv1-child"), undefined);
    await assertRejects(() =>
      rpc.dispatch("permission.auto", {
        sessionID: "tstv1-root",
        enabled: "true",
      })
    );
    await assertRejects(
      () =>
        rpc.dispatch("permission.auto", {
          sessionID: "tstv1-missing",
          enabled: true,
        }),
      Error,
      "That session is no longer available.",
    );
    assertEquals(store.enabled(), []);
    await rpc.dispatch("permission.auto", {
      sessionID: "tstv1-root",
      enabled: true,
    });
    await rpc.dispatch("permission.auto", {
      sessionID: "tstv1-root",
      enabled: false,
    });
    held.resolve(requests);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(replies, [], "Off wins over a previously started list");
    assertEquals(store.list(["tstv1-root", "tstv1-child"], undefined, 101), []);
    hold = false;
    await rpc.dispatch("permission.auto", {
      sessionID: "tstv1-root",
      enabled: true,
    });
    await waitFor(
      () => store.list(["tstv1-child"], undefined, 101),
      (rows) => rows.length === 1,
    );
    assertEquals(
      store.list(["tstv1-child"], undefined, 101)[0].outcome,
      "started",
    );
    index.upsert(entry("tstv1-child", "tstv1-root"));
    await assertRejects(
      () =>
        rpc.dispatch("permission.reply", {
          sessionID: "tstv1-child",
          requestID: "one",
          optionId: "reject",
          message: "conflicting action",
        }),
      Error,
      "already being answered",
    );
    ack.resolve();
    await waitFor(
      () => store.list(["tstv1-child"], undefined, 101)[0].outcome,
      (outcome) => outcome === "confirmed",
    );
    index.upsert(entry("tstv1-root"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(replies, [{
      sessionID: "tstv1-child",
      requestID: "one",
      optionId: "once",
    }]);
    assertEquals(feature.owner("tstv1-other"), undefined);
    assertEquals(feature.owner("tstv1-cycle-a"), undefined);
    const rows = store.list(["tstv1-child"], undefined, 101);
    assertEquals([rows[0].source, rows[0].owner], ["auto", "tstv1-root"]);
    feature.close();
    await db.close();
    closed = true;
    const reopened = new OtkDb(root, [permissionMigrations], { busyms: 5000 });
    try {
      const persisted = new PermissionStore(reopened);
      assertEquals(persisted.enabled(), ["tstv1-root"]);
      assert(persisted.confirmed("tstv1-child", "one"));
      assertEquals(
        persisted.list(["tstv1-child"], undefined, 101)[0].outcome,
        "confirmed",
      );
      const restoredIndex = new IndexStore();
      const restoredFeature = new PermissionFeature(
        persisted,
        restoredIndex,
        capability,
      );
      try {
        restoredIndex.reset([
          entry("tstv1-root"),
          entry("tstv1-child", "tstv1-root"),
          entry("tstv1-other"),
          entry("tstv1-cycle-a", "tstv1-cycle-b"),
          entry("tstv1-cycle-b", "tstv1-cycle-a"),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assertEquals(
          replies.length,
          1,
          "A confirmed request cannot be sent again after reopening otk.db",
        );
        requests.push(request("late-child"));
        restoredIndex.reset([
          entry("tstv1-child", "tstv1-root"),
          entry("tstv1-other"),
        ]);
        await waitFor(
          () => persisted.confirmed("tstv1-child", "late-child"),
          (confirmed) => confirmed,
        );
        assertEquals(
          replies.length,
          2,
          "A known helper inherits even when its policy owner is outside the live index window",
        );
        assertEquals(
          persisted.list(["tstv1-root"], undefined, 101).length,
          2,
          "Historical family membership is persisted, not reconstructed from the current index",
        );
      } finally {
        restoredFeature.close();
      }
    } finally {
      await reopened.close();
    }
  } finally {
    feature.close();
    if (!closed) await db.close();
  }
});

test("automatic Allow once is kind-agnostic for bash, edit and optional-metadata generic permissions", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    }),
    store = new PermissionStore(db),
    index = new IndexStore();
  const pending: PermissionRequest[] = [request("bash"), {
    ...request("edit"),
    kind: "edit",
    detail: {
      kind: "edit",
      files: [{
        path: "/project/file.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        hunks: [],
      }],
    },
  }, {
    ...request("web"),
    kind: "websearch",
    patterns: ["exact query"],
    detail: { kind: "generic", summary: "exact query" },
  }];
  const replies: unknown[] = [];
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve(pending),
    replyPermission: (input) => {
      replies.push(input);
      return Promise.resolve();
    },
  });
  try {
    store.setAuto("tstv1-root", true);
    index.reset([entry("tstv1-root"), entry("tstv1-child", "tstv1-root")]);
    await waitFor(
      () =>
        store.list(["tstv1-root"], undefined, 101).filter((row) =>
          row.outcome === "confirmed"
        )
          .length,
      (count) => count === 3,
    );
    assertEquals(
      replies,
      pending.map((item) => ({
        sessionID: item.sessionID,
        requestID: item.id,
        optionId: "once",
      })),
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("permission activity journals manual outcomes, errors and shutdown uncertainty, and pages complete family metadata", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    }),
    store = new PermissionStore(db, () => 123),
    index = new IndexStore();
  let pending = request("manual", "tstv1-root");
  let fail = false;
  let failure: unknown = new Error("native failure");
  let hold: ReturnType<typeof deferred<void>> | undefined;
  const capability = {
    listPermissions: () => Promise.resolve([pending]),
    replyPermission: () =>
      fail ? Promise.reject(failure) : hold?.promise ?? Promise.resolve(),
  };
  const feature = new PermissionFeature(store, index, capability),
    rpc = new RpcRegistry(backend(capability), db);
  feature.register(rpc);
  try {
    index.reset([
      entry("tstv1-root"),
      entry("tstv1-child", "tstv1-root"),
      entry("tstv1-other"),
    ]);
    await feature.reply({
      sessionID: "tstv1-root",
      requestID: pending.id,
      optionId: "reject",
      message: "Keep exact feedback",
    });
    assertEquals(
      store.list(["tstv1-root"], undefined, 101)[0].message,
      "Keep exact feedback",
    );
    assertEquals(
      store.list(["tstv1-root"], undefined, 101)[0].source,
      "manual",
    );
    await assertRejects(
      () =>
        feature.reply({
          sessionID: "tstv1-child",
          requestID: pending.id,
          optionId: "once",
        }),
      Error,
      "no longer pending",
    );
    pending = request("failed", "tstv1-root");
    fail = true;
    await assertRejects(
      () =>
        feature.reply({
          sessionID: "tstv1-root",
          requestID: pending.id,
          optionId: "once",
        }),
      Error,
      "native failure",
    );
    assertEquals([
      store.list(["tstv1-root"], undefined, 101)[0].outcome,
      store.list(["tstv1-root"], undefined, 101)[0].error,
    ], ["failed", "native failure"]);
    for (
      const [id, rejection] of [["string-failure", "plain rejection"], [
        "undefined-failure",
        undefined,
      ]] as const
    ) {
      pending = request(id, "tstv1-root");
      failure = rejection;
      await feature.reply({
        sessionID: "tstv1-root",
        requestID: pending.id,
        optionId: "once",
      }).then(
        () => assert(false, "The reply must reject"),
        (error) => assertEquals(error, rejection),
      );
      assertEquals(
        store.list(["tstv1-root"], undefined, 101)[0].outcome,
        "failed",
        "A non-Error rejection must never be recorded as a confirmed reply",
      );
      assertEquals(store.confirmed("tstv1-root", pending.id), false);
    }
    fail = false;
    for (let n = 0; n < 105; n++) {
      const req = request(`history-${n}`, n % 2 ? "tstv1-child" : "tstv1-root");
      const id = store.start({
        session: req.sessionID,
        requestID: req.id,
        request: JSON.stringify(req),
        reply: "once",
        source: "auto",
        owner: "tstv1-root",
      }, req.sessionID === "tstv1-child" ? ["tstv1-root"] : []);
      store.finish(id, { outcome: "confirmed" });
    }
    index.reset([entry("tstv1-root"), entry("tstv1-other")]);
    const first = await rpc.dispatch("permission.activity", {
      sessionID: "tstv1-root",
    }) as { entries: { id: number }[]; before: number };
    assertEquals(first.entries.length, 100);
    const next = await rpc.dispatch("permission.activity", {
      sessionID: "tstv1-root",
      before: first.before,
    }) as { entries: { id: number }[]; before?: number };
    assertEquals(next.entries.length, 9);
    assertEquals(next.before, undefined);
    assertEquals(
      new Set([...first.entries, ...next.entries].map((row) => row.id)).size,
      109,
    );
    pending = request("uncertain", "tstv1-root");
    hold = deferred<void>();
    const reply = feature.reply({
      sessionID: "tstv1-root",
      requestID: pending.id,
      optionId: "once",
    });
    await waitFor(
      () => store.list(["tstv1-root"], undefined, 101)[0].requestID,
      (id) => id === "uncertain",
    );
    feature.close();
    hold.resolve();
    await reply;
    assertEquals(
      store.list(["tstv1-root"], undefined, 101)[0].outcome,
      "started",
      "Shutdown cannot claim an unobserved acknowledgement succeeded",
    );
    assert(
      !belongsToSession("tstv1-child", "tstv1-root", (id) => index.get(id)),
      "The helper is absent from the live family while its historical activity remains complete",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("2.375: PermissionFeature.open suppresses identical approvals snapshots on unrelated index entry changes", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  const index = new IndexStore();
  const feature = new PermissionFeature(store, index, undefined);
  try {
    const entries = new Set<string>(["tstv1-a"]);
    const view: ViewLease = {
      directory: "/proj",
      selected: "tstv1-a",
      epoch: 1,
      crumbs: [],
      rows: [],
    };
    const socket = feature.open(
      () => view,
      "sock-1",
      () => entries,
    );
    const frames: unknown[] = [];
    const unlisten = socket.listen((frame) => frames.push(frame));
    const snap = await socket.snapshot?.();
    assert(snap?.t === "approvals");
    assertEquals(
      approvalsPayloadSignature(snap.approvals),
      approvalsPayloadSignature(structuredClone(snap.approvals)),
    );

    // Adding unrelated sessions without approval policies must emit zero duplicate frames.
    entries.add("tstv1-b");
    socket.entriesChanged!(["tstv1-b"]);
    entries.add("tstv1-c");
    socket.entriesChanged!(["tstv1-c"]);
    assertEquals(frames.length, 0);

    unlisten();
  } finally {
    feature.close();
    await db.close();
  }
});
