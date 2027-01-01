// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { test } from "../../support/resources.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  OtkDb,
  type PermissionChange,
  type PermissionJournalState,
  permissionMigrations,
  PermissionStore,
} from "@otk/store";
import type { Harness } from "@otk/harness";
import type { PermissionRequest, ServerFrame } from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import {
  beginApprovalActivity,
  decideAutoScanAction,
  manualReplyOwner,
  manualUnsettledFailure,
  PermissionFeature,
} from "../../../core/features/approvals.ts";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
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
    assertEquals(
      feature.manualPermissionKeys(request.sessionID, [request.id]),
      [
        request.id,
      ],
    );
  } finally {
    feature.close();
    await db.close();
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
    await db.close();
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
    await db.close();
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
    replyPermission: (_input, _context, automatic) => {
      if (!automatic) return Promise.resolve();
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
    assertEquals(
      feature.manualPermissionKeys(request.sessionID, [request.id]),
      [
        request.id,
      ],
    );
    await feature.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      optionId: standardPermissionOptions[0].id,
    });
    const rows = store.list([request.sessionID], undefined, 100);
    assertEquals(rows.map((r) => [r.source, r.outcome]), [
      ["manual", "confirmed"],
      ["auto", "failed"],
    ]);
    assertEquals(
      JSON.parse(rows[1].failure!).code,
      "permission.superseded-manual",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("automatic scan decisions cover policy, journal, in-flight, options and attempts", () => {
  const journals: PermissionJournalState[] = [
    undefined,
    "started",
    "confirmed",
    "orphaned-auto",
  ];
  for (const ruleEnabled of [false, true]) {
    for (const hasAllowOnce of [false, true]) {
      for (const journal of journals) {
        for (const inFlight of [false, true]) {
          for (const attempted of [false, true]) {
            const input = {
              ruleEnabled,
              hasAllowOnce,
              journal,
              inFlight,
              attempted,
            };
            const expected = !ruleEnabled || journal === "confirmed" || inFlight
              ? "skip"
              : journal === "started" || !hasAllowOnce
              ? "fallback"
              : attempted
              ? "skip"
              : "dispatch";
            assertEquals(
              decideAutoScanAction(input),
              expected,
              JSON.stringify(input),
            );
          }
        }
      }
    }
  }
});

function recoveryRequest(id = "orphan"): PermissionRequest {
  return {
    id,
    sessionID: "tstv1-root",
    kind: "bash",
    title: "bash",
    patterns: ["printf recovered"],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    time: 1,
    detail: { kind: "bash", command: "printf recovered" },
  };
}

function recoveryActivity(
  request: PermissionRequest,
  source: "auto" | "manual" = "auto",
) {
  return {
    session: request.sessionID,
    requestID: request.id,
    request: JSON.stringify(request),
    source,
    reply: "once" as const,
  };
}

test("approval admission retires and replaces orphaned starts atomically with merged family notices", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), request = recoveryRequest();
  try {
    const activity = recoveryActivity(request);
    store.start(activity, ["old-root"]);
    const watermark = store.start(activity, ["other-root"]);
    const changes: PermissionChange[] = [];
    store.listen((change) => changes.push(change));
    const start = store.start.bind(store);
    store.start = () => {
      throw new Error("insert failed");
    };
    assertThrows(
      () =>
        beginApprovalActivity(store, {
          activity,
          ancestors: ["new-root"],
          bootWatermark: watermark,
        }),
      Error,
      "insert failed",
    );
    assertEquals(changes, []);
    assertEquals(
      store.list([request.sessionID], undefined, 100).map((r) => r.outcome),
      ["started", "started"],
    );
    store.start = start;
    const admitted = beginApprovalActivity(store, {
      activity,
      ancestors: ["new-root"],
      bootWatermark: watermark,
      targetLabel: "Recovered session",
    });
    assert(admitted.state === "started");
    assert(admitted.id > watermark);
    assertEquals(changes.length, 1);
    assert(changes[0].kind === "activity");
    assertEquals(
      [...changes[0].sessions].sort(),
      [
        "new-root",
        "old-root",
        "other-root",
        request.sessionID,
      ].sort(),
    );
    assertEquals(changes[0].requests, [{
      session: request.sessionID,
      requestID: request.id,
      outcome: "started",
    }]);
    const rows = store.list([request.sessionID], undefined, 100);
    assertEquals(rows.map((r) => r.outcome), ["started", "failed", "failed"]);
    for (const row of rows.slice(1)) {
      const failure = JSON.parse(row.failure!);
      assertEquals(failure.code, "permission.interrupted");
      assertEquals(failure.retry, "new-intent");
      assertEquals(failure.facts.action, "permission.reply");
      assertEquals(failure.facts.target.label, "Recovered session");
      assertEquals(row.error, failure.facts.reason);
      assertEquals(typeof failure.diagnosticID, "string");
    }
    assertEquals(
      beginApprovalActivity(store, {
        activity,
        ancestors: [],
        bootWatermark: watermark,
      }),
      { state: "unconfirmed" },
      "In-process replacement is never auto-resent",
    );
  } finally {
    await db.close();
  }
});

for (const source of ["auto", "manual"] as const) {
  test(`manual admission preserves ${source === "manual" ? "manual custody" : "explicit takeover of automatic custody"}`, async () => {
    const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    });
    const store = new PermissionStore(db), request = recoveryRequest();
    try {
      const old = store.start(recoveryActivity(request, source));
      const activity = recoveryActivity(request, "manual");
      const admitted = beginApprovalActivity(store, {
        activity,
        ancestors: [],
        targetLabel: "Manual target",
      });
      const rows = store.list([request.sessionID], undefined, 100);
      if (source === "manual") {
        assertEquals(admitted, { state: "unconfirmed" });
        assertEquals(rows.map((r) => [r.id, r.outcome]), [[old, "started"]]);
      } else {
        assert(admitted.state === "started");
        assertEquals(rows.map((r) => [r.source, r.outcome]), [
          ["manual", "started"],
          ["auto", "failed"],
        ]);
        const failure = JSON.parse(rows[1].failure!);
        assertEquals(failure.code, "permission.superseded-manual");
        assertEquals(failure.facts.target.label, "Manual target");
        assertEquals(rows[1].error, failure.facts.reason);
      }
    } finally {
      await db.close();
    }
  });
}

test("automatic admission never overrides manual starts and confirmed outcomes always win", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), request = recoveryRequest();
  try {
    const activity = recoveryActivity(request);
    store.start(activity);
    const manual = store.start(recoveryActivity(request, "manual"));
    assertEquals(
      beginApprovalActivity(store, {
        activity,
        ancestors: [],
        bootWatermark: store.latestActivityID(),
      }),
      { state: "unconfirmed" },
    );
    assertEquals(
      store.list([request.sessionID], undefined, 100).map((r) => r.outcome),
      ["started", "started"],
    );
    store.finish(manual, { outcome: "confirmed" });
    assertEquals(
      beginApprovalActivity(store, {
        activity,
        ancestors: [],
        bootWatermark: store.latestActivityID(),
      }),
      { state: "confirmed" },
    );
  } finally {
    await db.close();
  }
});

for (const unknown of [false, true]) {
  test(`startup orphan recovery ${unknown ? "fences unknown delivery and allows manual takeover" : "confirms exactly once"}`, async () => {
    const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    });
    const store = new PermissionStore(db), index = new IndexStore();
    const request = recoveryRequest();
    const orphan = store.start(recoveryActivity(request));
    const absent = store.start(recoveryActivity(recoveryRequest("absent")));
    store.setAuto(request.sessionID, true);
    let autoAttempts = 0, manualAttempts = 0;
    const feature = new PermissionFeature(store, index, {
      listPermissions: () => Promise.resolve([request]),
      replyPermission: (_input, _context, automatic) => {
        if (!automatic) {
          manualAttempts++;
          return Promise.resolve();
        }
        autoAttempts++;
        return unknown
          ? Promise.reject(
            new OperationFailure(
              "unknown",
              "native.unknown",
              new Error("lost acknowledgement"),
            ),
          )
          : Promise.resolve();
      },
    });
    try {
      index.reset([entry(request.sessionID)]);
      await waitFor(() => autoAttempts, (n) => n === 1);
      await tick();
      let rows = store.list([request.sessionID], undefined, 100);
      assertEquals(rows.find((r) => r.id === orphan)!.outcome, "failed");
      assertEquals(
        JSON.parse(rows.find((r) => r.id === orphan)!.failure!).code,
        "permission.interrupted",
      );
      assertEquals(rows.find((r) => r.id === absent)!.outcome, "started");
      assertEquals(rows[0].outcome, unknown ? "started" : "confirmed");
      for (let n = 0; n < 3; n++) {
        feature.connection("reconnecting");
        index.reset([entry(request.sessionID)]);
        feature.connection("connected");
        index.upsert(entry(request.sessionID));
        await tick();
      }
      assertEquals(autoAttempts, 1);
      if (unknown) {
        assertEquals(
          feature.manualPermissionKeys(request.sessionID, [request.id]),
          [
            request.id,
          ],
        );
        await feature.reply({
          sessionID: request.sessionID,
          requestID: request.id,
          optionId: standardPermissionOptions[0].id,
        });
        rows = store.list([request.sessionID], undefined, 100);
        assertEquals(manualAttempts, 1);
        assertEquals(rows[0].source, "manual");
        assertEquals(rows[0].outcome, "confirmed");
        assertEquals(
          JSON.parse(rows[1].failure!).code,
          "permission.superseded-manual",
        );
        assertEquals(
          feature.manualPermissionKeys(request.sessionID, [request.id]),
          [],
        );
      }
    } finally {
      feature.close();
      await db.close();
    }
  });
}

test("auto-off manual reply supersedes a pre-boot automatic start", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request = recoveryRequest();
  store.start(recoveryActivity(request));
  let attempts = 0;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: () => {
      attempts++;
      return Promise.resolve();
    },
  });
  try {
    index.reset([entry(request.sessionID)]);
    await feature.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      optionId: standardPermissionOptions[0].id,
    });
    assertEquals(attempts, 1);
    const rows = store.list([request.sessionID], undefined, 100);
    assertEquals(rows.map((r) => [r.source, r.outcome]), [
      ["manual", "confirmed"],
      ["auto", "failed"],
    ]);
    assertEquals(
      JSON.parse(rows[1].failure!).code,
      "permission.superseded-manual",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("automatic permission without allow-once falls back without dispatch", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request: PermissionRequest = {
    ...recoveryRequest(),
    options: [{ id: "vendor.other", kind: "other", label: "Custom" }],
  };
  let attempts = 0;
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: () => {
      attempts++;
      return Promise.resolve();
    },
  });
  try {
    store.setAuto(request.sessionID, true);
    index.reset([entry(request.sessionID)]);
    await waitFor(
      () => feature.manualPermissionKeys(request.sessionID, [request.id]),
      (keys) => keys.length === 1,
    );
    assertEquals(attempts, 0);
    assertEquals(store.list([request.sessionID], undefined, 100), []);
  } finally {
    feature.close();
    await db.close();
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
    index.reset([entry("tstv1-root")]);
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
    index.upsert(entry("tstv1-root"));
    await tick();
    assertEquals(
      lists,
      2,
      "a relevant inventory signal rediscovers it without another reply",
    );
    assertEquals(attempts, 1);
    request = {
      ...request,
      detail: { kind: "bash", command: "printf changed" },
    };
    index.upsert(entry("tstv1-root"));
    await tick();
    assertEquals(attempts, 1);
    index.reset([entry("tstv1-root")]);
    await tick();
    assertEquals(attempts, 1);
    present = false;
    index.upsert(entry("tstv1-root"));
    await tick();
    present = true;
    index.reset([entry("tstv1-root")]);
    feature.connection("reconnecting");
    feature.connection("connected");
    await tick();
    assertEquals(attempts, 1);
    request = { ...request, id: "new-identity" };
    index.upsert(entry("tstv1-root"));
    await waitFor(() => attempts, (n) => n === 2);
  } finally {
    feature.close();
    await db.close();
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
    await db.close();
  }
  const reopened = new OtkDb(path, [permissionMigrations], { busyms: 5000 });
  try {
    assertEquals(new PermissionStore(reopened).enabled(), []);
  } finally {
    await reopened.close();
  }
});

test("manualReplyOwner and manualUnsettledFailure produce exact owner key and public failure", () => {
  assertEquals(
    manualReplyOwner({
      clientID: "c1",
      key: "k1",
      window: "w1",
    }),
    JSON.stringify(["permission-reply", "c1", "k1", "w1", null]),
  );
  assertEquals(
    manualReplyOwner({
      clientID: "c1",
      key: "k1",
      window: "w1",
      origin: "composer",
    }),
    JSON.stringify(["permission-reply", "c1", "k1", "w1", "composer"]),
  );
  const unsettled = manualUnsettledFailure("Target Session");
  const parsed = JSON.parse(unsettled.failure);
  assertEquals(parsed.code, "permission.still-pending");
  assertEquals(parsed.retry, "new-intent");
  assertEquals(parsed.facts.action, "permission.reply");
  assertEquals(parsed.facts.actionLabel, "Permission reply");
  assertEquals(parsed.facts.target.label, "Target Session");
  assertEquals(unsettled.error, parsed.facts.reason);
  assertEquals(typeof parsed.diagnosticID, "string");
});

test("unsettleManualStart retires only the exact owner, preserves manual fallback across scans and restarts, and allows fresh manual takeover", async () => {
  const path = await fixture();
  const db = new OtkDb(path, [permissionMigrations], { busyms: 5000 });
  const store = new PermissionStore(db), index = new IndexStore();
  const request = recoveryRequest("manual-takeover");
  const ownerA = {
    clientID: "client-a",
    key: "key-a",
    window: "win-a",
  };
  const ownerB = {
    clientID: "client-b",
    key: "key-b",
    window: "win-b",
  };
  const op = (key: typeof ownerA) => ({
    key,
    signal: new AbortController().signal,
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
  });
  let autoAttempts = 0;
  const manualReplies: { optionId: string; message?: string }[] = [];
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: (input, _context, automatic) => {
      if (automatic) {
        autoAttempts++;
        return Promise.resolve();
      }
      manualReplies.push({ optionId: input.optionId, message: input.message });
      return Promise.resolve();
    },
  });
  try {
    store.setAuto(request.sessionID, true);
    store.start({
      ...recoveryActivity(request, "manual"),
      owner: manualReplyOwner(ownerA),
    });
    index.reset([entry(request.sessionID)]);
    await waitFor(
      () => feature.manualPermissionKeys(request.sessionID, [request.id]),
      (keys) => keys.length === 1,
    );
    assertEquals(autoAttempts, 0);

    // Different owner cannot unsettle ownerA's active manual start.
    assertEquals(
      feature.unsettleManualStart(request.sessionID, request.id, op(ownerB)),
      false,
    );
    assertEquals(store.unconfirmedManual(request.sessionID, request.id), true);

    // Exact owner retires its manual start and preserves manual fallback.
    assertEquals(
      feature.unsettleManualStart(request.sessionID, request.id, op(ownerA)),
      true,
    );
    assertEquals(store.unconfirmedManual(request.sessionID, request.id), false);
    assertEquals(
      feature.unsettleManualStart(request.sessionID, request.id, op(ownerA)),
      false,
      "Second unsettle call is an idempotent no-op",
    );

    // Auto-approve scans must still keep the ask in manual fallback, never stealing it.
    feature.connection("reconnecting");
    index.reset([entry(request.sessionID)]);
    feature.connection("connected");
    index.upsert(entry(request.sessionID));
    await tick();
    assertEquals(autoAttempts, 0);
    assertEquals(
      feature.manualPermissionKeys(request.sessionID, [request.id]),
      [request.id],
    );
  } finally {
    feature.close();
    await db.close();
  }

  // Fresh PermissionFeature restart also keeps the retired manual ask in manual fallback
  // and allows a new manual reply choosing a different option (reject) to succeed.
  const reopened = new OtkDb(path, [permissionMigrations], { busyms: 5000 });
  const reopenedStore = new PermissionStore(reopened);
  const reopenedIndex = new IndexStore();
  let restartedAutoAttempts = 0;
  const restarted = new PermissionFeature(reopenedStore, reopenedIndex, {
    listPermissions: () => Promise.resolve([request]),
    replyPermission: (input, _context, automatic) => {
      if (automatic) {
        restartedAutoAttempts++;
        return Promise.resolve();
      }
      manualReplies.push({ optionId: input.optionId, message: input.message });
      return Promise.resolve();
    },
  });
  try {
    reopenedIndex.reset([entry(request.sessionID)]);
    await waitFor(
      () => restarted.manualPermissionKeys(request.sessionID, [request.id]),
      (keys) => keys.length === 1,
    );
    await tick();
    assertEquals(restartedAutoAttempts, 0);

    await restarted.reply(
      {
        sessionID: request.sessionID,
        requestID: request.id,
        optionId: "reject",
        message: "Do not run this",
      },
      op(ownerB),
      request,
      { resending: false },
    );
    assertEquals(manualReplies, [{
      optionId: "reject",
      message: "Do not run this",
    }]);
    const rows = reopenedStore.list([request.sessionID], undefined, 100);
    assertEquals(rows.map((r) => [r.source, r.reply, r.outcome]), [
      ["manual", "reject", "confirmed"],
      ["manual", "once", "failed"],
    ]);
    assertEquals(
      JSON.parse(rows[1].failure!).code,
      "permission.still-pending",
    );
    assertEquals(
      restarted.manualPermissionKeys(request.sessionID, [request.id]),
      [],
    );
  } finally {
    restarted.close();
    await reopened.close();
  }
});
