// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { test } from "../../support/resources.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import type { Harness } from "@otk/harness";
import type { PermissionRequest, ServerFrame } from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import { PermissionFeature } from "../../../core/features/approvals.ts";
import { bindReportedReads } from "../../../core/reports/reads.ts";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { fixture } from "../../support/config.ts";
import { waitFor } from "../../support/wait-for.ts";
import { permissionEntry as entry } from "../../support/hosted-approvals.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("proven undispatched retries back off, survive snapshots and stop after three attempts", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request: PermissionRequest = {
    id: "retry-bound",
    sessionID: "tstv1-root",
    kind: "read",
    title: "Read",
    time: 1,
    patterns: ["file.ts"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "file.ts" },
  };
  const times: number[] = [];
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: () => {
      times.push(Date.now());
      return Promise.reject(
        new OperationFailure(
          "unavailable",
          "native.unavailable",
          new Error("not dispatched"),
        ),
      );
    },
  });
  try {
    store.setAuto(request.sessionID, true);
    index.reset([entry(request.sessionID)]);
    await waitFor(() => times.length, (n) => n === 1);
    for (let n = 0; n < 3; n++) {
      feature.connection("reconnecting");
      index.reset([entry(request.sessionID)]);
      feature.connection("connected");
      await tick();
    }
    assertEquals(
      times.length,
      1,
      "Publication and readiness cannot bypass backoff",
    );
    await waitFor(() => times.length, (n) => n === 3);
    assertEquals(times[1] - times[0] >= 250, true);
    assertEquals(times[2] - times[1] >= 1000, true);
    for (let n = 0; n < 3; n++) {
      feature.connection("reconnecting");
      index.reset([entry(request.sessionID)]);
      feature.connection("connected");
      await tick();
    }
    assertEquals(times.length, 3);
  } finally {
    feature.close();
    db.close();
  }
});

test("startup pending permission waits for native readiness and is answered exactly once", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request: PermissionRequest = {
    id: "startup",
    sessionID: "tstv1-root",
    kind: "edit",
    title: "Edit",
    time: 1,
    patterns: ["file.ts"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "file.ts" },
  };
  let ready = false, attempts = 0, lists = 0;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => {
      lists++;
      return Promise.resolve([request]);
    },
    replyPermission: () => {
      attempts++;
      return ready ? Promise.resolve() : Promise.reject(
        new OperationFailure(
          "unavailable",
          "native.unavailable",
          new Error("Not connected yet"),
        ),
      );
    },
  });
  try {
    feature.connection("connecting");
    store.setAuto("tstv1-root", true);
    index.reset([entry("tstv1-root")]);
    await tick();
    assertEquals([
      lists,
      attempts,
      store.list([request.sessionID], undefined, 100).length,
    ], [0, 0, 0]);
    ready = true;
    feature.connection("connected");
    await waitFor(
      () => store.confirmed(request.sessionID, request.id),
      Boolean,
    );
    feature.connection("connected");
    index.upsert(entry("tstv1-root"));
    await tick();
    assertEquals(attempts, 1);
    assertEquals(
      store.list([request.sessionID], undefined, 100).map((row) => row.outcome),
      ["confirmed"],
    );
  } finally {
    feature.close();
    db.close();
  }
});

test("unavailable auto replies retry only after connection readiness; real refusals stay failed once", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request: PermissionRequest = {
    id: "retry",
    sessionID: "tstv1-root",
    kind: "edit",
    title: "Edit",
    time: 1,
    patterns: ["file.ts"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "file.ts" },
  };
  let attempts = 0;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: () => {
      attempts++;
      return Promise.reject(
        new OperationFailure(
          attempts === 1 ? "unavailable" : "rejected",
          attempts === 1 ? "native.unavailable" : "native.rejected",
          new Error("diagnostic only"),
          {
            reason: attempts === 1
              ? "Native connection lost before dispatch"
              : "Policy refused this reply",
            status: 403,
          },
        ),
      );
    },
  });
  try {
    store.setAuto(request.sessionID, true);
    index.reset([entry(request.sessionID)]);
    await waitFor(() => attempts, (n) => n === 1);
    await tick();
    assertEquals(store.unconfirmed(request.sessionID, request.id), false);
    for (let n = 0; n < 4; n++) {
      index.upsert(entry(request.sessionID));
      await tick();
    }
    assertEquals(attempts, 1);
    feature.connection("reconnecting");
    feature.connection("connected");
    await waitFor(() => attempts, (n) => n === 2);
    await tick();
    for (let n = 0; n < 4; n++) {
      feature.connection("reconnecting");
      feature.connection("connected");
      index.upsert(entry(request.sessionID));
      await tick();
    }
    assertEquals(attempts, 2);
    const records = store.list([request.sessionID], undefined, 100);
    assertEquals(records.map((row) => row.outcome), ["failed", "failed"]);
    assertEquals(records[0].error, "Policy refused this reply");
    const failure = JSON.parse(records[0].failure!);
    assertEquals(failure.facts.reason, "Policy refused this reply");
    assertEquals(failure.facts.action, "permission.reply");
    assertEquals(
      failure.facts.recovery,
      "Review this request before trying again.",
    );
    assertEquals(failure.retry, "new-intent");
  } finally {
    feature.close();
    db.close();
  }
});

test("uncertain automatic delivery is never retried after reconnect", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request: PermissionRequest = {
    id: "unknown",
    sessionID: "tstv1-root",
    kind: "edit",
    title: "Edit",
    time: 1,
    patterns: ["file.ts"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "file.ts" },
  };
  let attempts = 0;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: () => {
      attempts++;
      return Promise.reject(
        new OperationFailure(
          "unknown",
          "native.unknown",
          new Error("Lost after dispatch"),
        ),
      );
    },
  });
  try {
    store.setAuto(request.sessionID, true);
    index.reset([entry(request.sessionID)]);
    await waitFor(() => attempts, (n) => n === 1);
    await tick();
    for (let n = 0; n < 4; n++) {
      feature.connection("reconnecting");
      feature.connection("connected");
      index.upsert(entry(request.sessionID));
      await tick();
    }
    assertEquals(attempts, 1);
    assertEquals(store.unconfirmed(request.sessionID, request.id), true);
    assertEquals(
      store.list([request.sessionID], undefined, 100).map((row) => row.outcome),
      ["started"],
    );
  } finally {
    feature.close();
    db.close();
  }
});

test("automatic refusal is attempted once per identity across changed details, absence and index replacements", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  let request: PermissionRequest = {
    id: "ask",
    sessionID: "tstv1-root",
    kind: "bash",
    title: "bash",
    time: 1,
    patterns: ["printf exact"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "bash", command: "printf exact" },
  };
  let attempts = 0, lists = 0, present = true;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => {
      lists++;
      return Promise.resolve(present ? [request] : []);
    },
    replyPermission: () => {
      attempts++;
      return Promise.reject(
        new OperationFailure(
          "rejected",
          "native.rejected",
          new Error("held failure"),
        ),
      );
    },
  });
  try {
    store.setAuto("tstv1-root", true);
    index.reset([{
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    }]);
    await waitFor(
      () => store.list(["tstv1-root"], undefined, 101)[0]?.outcome,
      (s) => s === "failed",
    );
    for (let n = 0; n < 12; n++) {
      index.upsert({ ...entry("tstv1-other"), timeUpdated: n + 2 });
      await tick();
    }
    assertEquals(
      [attempts, store.list(["tstv1-root"], undefined, 101).length],
      [1, 1],
    );
    assertEquals(
      lists,
      1,
      "unrelated updates do not rediscover the failed request",
    );
    // An identical republish with no permission change does not trigger a scan.
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    });
    await tick();
    assertEquals(lists, 1);
    assertEquals(attempts, 1);
    // A freshness transition (false -> true) triggers rediscovery without another reply.
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: false } },
    });
    await tick();
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    });
    await waitFor(() => lists, (n) => n >= 2);
    assertEquals(attempts, 1);
    request = {
      ...request,
      detail: { kind: "bash", command: "printf changed" },
    };
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    });
    await tick();
    assertEquals(attempts, 1);
    index.reset([{
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    }]);
    await tick();
    assertEquals(attempts, 1);
    present = false;
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    });
    await tick();
    present = true;
    index.reset([{
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["ask"], fresh: true } },
    }]);
    feature.connection("reconnecting");
    feature.connection("connected");
    await tick();
    assertEquals(attempts, 1);
    // Same-count identity swap triggers #scan and auto-approves the new key.
    request = { ...request, id: "new-identity" };
    index.upsert({
      ...entry("tstv1-root"),
      activity: { permissions: { keys: ["new-identity"], fresh: true } },
    });
    await waitFor(() => attempts, (n) => n === 2);
  } finally {
    feature.close();
    db.close();
  }
});

test("C4: #scan intersects reported permissions with fresh activity.permissions.keys and ignores stale keys", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const makeRequest = (id: string): PermissionRequest => ({
    id,
    sessionID: "tstv1-root",
    kind: "read",
    title: "Read",
    time: 1,
    patterns: ["file.ts"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "file.ts" },
  });
  const replied: string[] = [];
  const capability = {
    listPermissions: () => Promise.resolve([]),
    replyPermission: (reply: { requestID: string }) => {
      replied.push(reply.requestID);
      return Promise.resolve();
    },
  };
  const core = {
    kind: "test",
    version: "1",
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    subscriptions() {},
    identities: () => Promise.resolve([]),
    getSession: () => Promise.reject(new Error("unused")),
    listChildren: () => Promise.resolve([]),
    listSessions: () =>
      Promise.resolve({ items: [], older: null, generation: "fixture" }),
    listMessages: () => Promise.reject(new Error("unused")),
    createSession: () => Promise.reject(new Error("unused")),
  };
  let reported: PermissionRequest[] = [
    makeRequest("stale-perm"),
    makeRequest("live-perm"),
  ];
  bindReportedReads(core, () =>
    ({
      requestViews: () =>
        reported.map((request) => ({ op: "permission.upsert", request })),
      requestsCovered: () => true,
    }) as unknown as NonNullable<
      Parameters<typeof bindReportedReads>[1] extends () => infer R ? R : never
    >);
  const instances = new InstanceRegistry(
    { id: "host", kind: "test" },
    { core, capabilities: { permissions: capability } } as unknown as Harness,
    undefined,
    true,
  );
  instances.default.connectionState = "connected";
  const feature = new PermissionFeature(store, index, undefined, instances);
  feature.instanceConnection("host", "connected");
  try {
    store.setAuto("tstv1-root", true);
    // When fresh: false, neither stale-perm nor live-perm may be auto-approved.
    index.reset([{
      ...entry("tstv1-root"),
      activityAuthority: "current",
      activity: {
        permissions: { keys: ["stale-perm", "live-perm"], fresh: false },
      },
    }]);
    await tick();
    assertEquals(replied, []);

    // When fresh: true with only ["live-perm"], stale-perm is excluded.
    index.upsert({
      ...entry("tstv1-root"),
      activityAuthority: "current",
      activity: { permissions: { keys: ["live-perm"], fresh: true } },
    });
    await waitFor(() => replied.length, (n) => n === 1);
    await tick();
    assertEquals(replied, ["live-perm"]);

    // Same-count replacement from ["live-perm"] to ["perm-b"] scans and approves perm-b.
    reported = [makeRequest("perm-b")];
    index.upsert({
      ...entry("tstv1-root"),
      activityAuthority: "current",
      activity: { permissions: { keys: ["perm-b"], fresh: true } },
    });
    await waitFor(() => replied.length, (n) => n === 2);
    assertEquals(replied, ["live-perm", "perm-b"]);
  } finally {
    feature.close();
    db.close();
  }
});

test("server rejects helper policy and removes deleted session policy durably without journal-driven policy revisions", async () => {
  const path = await fixture(),
    db = new OtkDb(path, [permissionMigrations], { busyms: 5000 });
  const store = new PermissionStore(db), index = new IndexStore();
  const capability = {
    listPermissions: () => Promise.resolve([]),
    replyPermission: () => Promise.resolve(),
  };
  const feature = new PermissionFeature(store, index, capability);
  const harness = {
    core: {
      identities: (ids: readonly string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            directory: "/owned",
            ...(id === "tstv1-child" ? { parentID: "tstv1-root" } : {}),
          })),
        ),
      getSession: (id: string) =>
        Promise.resolve({
          ...entry(id, id === "tstv1-child" ? "tstv1-root" : undefined),
          time: { created: 1, updated: 1 },
        }),
    },
    capabilities: { permissions: capability },
  } as unknown as Harness;
  const rpc = new RpcRegistry(harness, db), frames: ServerFrame[] = [];
  feature.register(rpc);
  feature.listen((frame) => frames.push(frame));
  try {
    await assertRejects(
      () =>
        rpc.dispatch("permission.auto", {
          sessionID: "tstv1-child",
          enabled: true,
        }),
      Error,
      "helper",
    );
    assertEquals(store.enabled(), []);
    index.reset([entry("tstv1-root"), entry("tstv1-child", "tstv1-root")]);
    await rpc.dispatch("permission.auto", {
      sessionID: "tstv1-root",
      enabled: true,
    });
    const revision = feature.get().revision;
    const id = store.start({
      session: "tstv1-child",
      requestID: "record",
      request: "{}",
      reply: "once",
      source: "auto",
      owner: "tstv1-root",
    }, ["tstv1-root"]);
    store.finish(id, { outcome: "confirmed" });
    assertEquals(
      feature.get().revision,
      revision,
      "journal writes do not mutate policy revision",
    );
    assertEquals(frames.filter((f) => f.t === "approvals").length, 1);
    assertEquals(frames.filter((f) => f.t === "approval.activity"), [
      { t: "approval.activity", sessions: ["tstv1-child", "tstv1-root"] },
      { t: "approval.activity", sessions: ["tstv1-child", "tstv1-root"] },
    ]);
    index.remove("tstv1-root");
    await tick();
    assertEquals(store.enabled(), []);
    assertEquals(feature.get().revision, revision + 1);
    assertEquals(frames.at(-1), { t: "approvals", approvals: feature.get() });
    store.setAuto("tstv1-outside-window", true);
    index.remove("tstv1-outside-window");
    await tick();
    assertEquals(
      store.enabled(),
      [],
      "Explicit deletion removes policy even without a live index row",
    );
  } finally {
    feature.close();
    db.close();
  }
  const reopened = new OtkDb(path, [permissionMigrations], { busyms: 5000 });
  try {
    assertEquals(new PermissionStore(reopened).enabled(), []);
  } finally {
    reopened.close();
  }
});
