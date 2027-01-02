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
import type {
  IndexEntry,
  PermissionRequest,
  PermissionsCapability,
  ServerFrame,
} from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import {
  beginApprovalActivity,
  decideAutoScanAction,
  decideUnknownAutoReconcile,
  isPlausiblePermissionRemoval,
  manualReplyOwner,
  manualUnsettledFailure,
  PermissionFeature,
  refusedMissingQuerySessions,
  unknownAutoReconcileDelayMs,
} from "../../../core/features/approvals.ts";
import { IndexStore, RpcRegistry } from "../../../core/mod.ts";
import { fixture } from "../../support/config.ts";
import { waitFor } from "../../support/wait-for.ts";
import { permissionEntry as entry } from "../../support/hosted-approvals.ts";
import { InstanceRegistry } from "../../../core/instances.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("unknown auto decisions and delays keep proof, policy, options and resend budgets separate", () => {
  assertEquals([0, 1, 2, 3, 2.9].map(unknownAutoReconcileDelayMs), [
    250,
    250,
    1000,
    4000,
    1000,
  ]);
  const input = {
    offered: true,
    ruleEnabled: true,
    hasAllowOnce: true,
    resendsUsed: 0,
  };
  assertEquals(decideUnknownAutoReconcile(input), "resend");
  assertEquals(
    decideUnknownAutoReconcile({
      ...input,
      offered: false,
      ruleEnabled: false,
    }),
    "confirm",
  );
  assertEquals(
    decideUnknownAutoReconcile({ ...input, ruleEnabled: false }),
    "retire-policy-off",
  );
  assertEquals(
    decideUnknownAutoReconcile({ ...input, hasAllowOnce: false }),
    "fallback-no-allow-once",
  );
  assertEquals(
    decideUnknownAutoReconcile({ ...input, resendsUsed: 2 }),
    "fallback-exhausted",
  );
  assertEquals(
    decideUnknownAutoReconcile({ ...input, maxResends: 0 }),
    "fallback-exhausted",
  );
  assertEquals(
    decideAutoScanAction({
      ruleEnabled: true,
      hasAllowOnce: false,
      journal: "started",
      inFlight: false,
      attempted: true,
      reconciling: true,
    }),
    "skip",
  );
  assertEquals(
    refusedMissingQuerySessions("root", [
      { sessionID: "child" },
      { sessionID: "root" },
      { sessionID: "child" },
    ]),
    ["root", "child"],
  );
});

function removalEntry(request: PermissionRequest): IndexEntry {
  return {
    ...entry(request.sessionID),
    activityAuthority: "current",
    attention: { ...entry(request.sessionID).attention, permissions: 0 },
    activity: { permissions: { fresh: true, keys: [] } },
  };
}

test("plausible removal requires current, fresh, count-consistent absence", () => {
  const request = recoveryRequest(), removed = removalEntry(request);
  assertEquals(isPlausiblePermissionRemoval(removed, request.id), true);
  for (
    const row of [
      undefined,
      entry(request.sessionID),
      { ...removed, deleted: { at: 1, how: "provider" as const } },
      { ...removed, activityAuthority: "stale" as const },
      { ...removed, activityAuthority: undefined },
      { ...removed, activity: { permissions: { fresh: false, keys: [] } } },
      { ...removed, attention: { ...removed.attention, permissions: 1 } },
      {
        ...removed,
        attention: { ...removed.attention, permissions: 1 },
        activity: { permissions: { fresh: true, keys: [request.id] } },
      },
    ]
  ) assertEquals(isPlausiblePermissionRemoval(row, request.id), false);
});

async function unknownFixture(
  overrides: Partial<PermissionsCapability> = {},
  registered = false,
) {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const request = recoveryRequest("live-unknown");
  const state = {
    rows: [request],
    sends: 0,
    probes: 0,
    reply: (_automatic?: true): Promise<void> =>
      Promise.reject(
        new OperationFailure("unknown", "native.unknown", undefined),
      ),
    current: (): Promise<PermissionRequest[]> => Promise.resolve([]),
  };
  const capability: PermissionsCapability = {
    listPermissions: () => Promise.resolve(state.rows),
    replyPermission: (_input, _operation, automatic) => {
      state.sends++;
      return state.reply(automatic);
    },
    currentPermissions: () => {
      state.probes++;
      return state.current();
    },
    ...overrides,
  };
  const instances = registered
    ? new InstanceRegistry(
      { id: "host", kind: "test" },
      { core: {}, capabilities: { permissions: capability } } as Harness,
    )
    : undefined;
  // Production's durable index ownership outlives registry removal; do not use
  // singleton inference as the fixture's session ownership authority.
  if (registered) index.sessionInstance = () => "host";
  const feature = new PermissionFeature(store, index, capability, instances);
  return {
    db,
    store,
    index,
    request,
    state,
    capability,
    feature,
    instances,
    async start() {
      store.setAuto(request.sessionID, true);
      index.reset([entry(request.sessionID)]);
      if (instances) feature.instanceConnection("host", "connected");
      await waitFor(() => state.sends, (n) => n === 1);
      await tick();
    },
    rows: () => store.list([request.sessionID], undefined, 100),
    manual: () => feature.manualPermissionKeys(request.sessionID, [request.id]),
    async close() {
      feature.close();
      await tick();
      await db.close();
    },
  };
}

test("unknown automatic live absence confirms only its exact activity and never resends", async () => {
  const f = await unknownFixture();
  try {
    await f.start();
    assertEquals(f.manual(), []);
    assertEquals(f.rows()[0].outcome, "started");
    await waitFor(
      () => f.store.confirmed(f.request.sessionID, f.request.id),
      Boolean,
    );
    assertEquals([f.state.sends, f.state.probes], [1, 1]);
    assertEquals(f.rows().map((r) => r.outcome), ["confirmed"]);
    assertEquals(f.manual(), []);
  } finally {
    await f.close();
  }
});

for (const mode of ["missing-current", "unpublished"] as const) {
  test(`reconciliation distinguishes absent native owner from missing current port: ${mode}`, async () => {
    const f = await unknownFixture({}, true);
    let active = true;
    const publication = f.instances!.default.publication.bind(
      f.instances!.default,
    );
    f.instances!.default.publication = () => ({
      ...publication(),
      active: () => active,
    });
    try {
      await f.start();
      if (mode === "missing-current") {
        delete f.capability.currentPermissions;
        await waitFor(f.manual, (keys) => keys.length === 1);
        assertEquals(f.state.probes, 0);
      } else {
        active = false;
        // Once its original backoff fires without a native owner, the request
        // remains pending without a probe or a manual fallback.
        await new Promise((r) =>
          setTimeout(r, unknownAutoReconcileDelayMs(1) + 25)
        );
        assertEquals([f.state.probes, f.manual().length], [0, 0]);
        active = true;
        f.index.reset([entry(f.request.sessionID)]);
        await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
        assertEquals(f.state.sends, 1);
      }
    } finally {
      await f.close();
    }
  });
}

for (
  const cleanup of [
    "remove-session",
    "delete-session",
    "remove-instance",
    "close",
  ] as const
) {
  test(`reconciliation timers retire on ${cleanup}`, async () => {
    const f = await unknownFixture({}, cleanup === "remove-instance");
    try {
      await f.start();
      if (cleanup === "remove-session") f.index.remove(f.request.sessionID);
      if (cleanup === "delete-session") {
        f.index.applyDigest({
          id: f.request.sessionID,
          revision: 1,
          deleted: { at: 1, how: "provider" },
          summary: { state: "digesting", revision: 1 },
          turns: { upsert: {}, remove: [] },
        });
      }
      if (cleanup === "remove-instance") {
        f.instances!.replaceDefault(
          { id: "host", kind: "test" },
          { core: {}, capabilities: {} } as Harness,
        );
      }
      f.index.reset([]);
      if (cleanup === "close") f.feature.close();
      assertEquals(f.feature.hasPendingForInstance("host"), false);
      assertEquals(
        f.rows()[0].outcome,
        "started",
        "Removal is not settlement proof",
      );
      // Leaving Deno's timer/resource sanitizers on proves timer cancellation.
    } finally {
      await f.close();
    }
  });
}

test("refused descendant reconciliation queries root as well and deduplicates its pending asks", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  const root = recoveryRequest("root-ask");
  const child = { ...root, id: "child-ask", sessionID: "tstv1-child" };
  const queried: string[] = [], sent: string[] = [];
  const feature = new PermissionFeature(store, index, {
    listPermissions: () => Promise.resolve([child]),
    currentPermissions: (id) => {
      queried.push(id);
      return Promise.resolve([root]);
    },
    replyPermission: (input) => {
      sent.push(input.requestID);
      return input.requestID === child.id
        ? Promise.reject(
          new OperationFailure(
            "rejected",
            "permission.inventory-changed",
            undefined,
            { status: 404 },
          ),
        )
        : Promise.resolve();
    },
  });
  try {
    index.reset([
      entry(root.sessionID),
      entry(child.sessionID, root.sessionID),
    ]);
    store.setAuto(root.sessionID, true);
    await waitFor(() => store.confirmed(root.sessionID, root.id), Boolean);
    assertEquals(new Set(queried), new Set([root.sessionID, child.sessionID]));
    assertEquals(sent, [child.id, root.id]);
    assertEquals(
      store.list([root.sessionID], undefined, 100).filter((r) =>
        r.requestID === root.id
      ).length,
      1,
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("index removal only accelerates an authoritative probe, never confirms directly", async () => {
  const f = await unknownFixture();
  const read = Promise.withResolvers<PermissionRequest[]>();
  f.state.current = () => read.promise;
  try {
    await f.start();
    for (
      const row of [
        { ...removalEntry(f.request), activityAuthority: "stale" as const },
        {
          ...removalEntry(f.request),
          attention: entry(f.request.sessionID).attention,
        },
      ]
    ) {
      f.index.upsert(row);
      assertEquals(f.state.probes, 0);
      assertEquals(f.rows()[0].outcome, "started");
    }
    f.index.upsert(removalEntry(f.request));
    assertEquals(f.state.probes, 1);
    assertEquals(f.rows()[0].outcome, "started");
    read.resolve([]);
    await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
    assertEquals(f.state.sends, 1);
  } finally {
    read.resolve([]);
    await f.close();
  }
});

test("removal preceding the unknown result schedules the native proof, not an index-based confirmation", async () => {
  const f = await unknownFixture();
  const read = Promise.withResolvers<PermissionRequest[]>();
  f.state.current = () => read.promise;
  f.state.reply = () => {
    f.index.upsert(removalEntry(f.request));
    return Promise.reject(
      new OperationFailure("unknown", "native.unknown", undefined),
    );
  };
  try {
    await f.start();
    assertEquals(f.state.probes, 1);
    assertEquals(f.rows()[0].outcome, "started");
    read.resolve([]);
    await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
    assertEquals(f.state.sends, 1);
  } finally {
    read.resolve([]);
    await f.close();
  }
});

test("a disconnected manual precheck cannot cancel unknown reconciliation", async () => {
  const f = await unknownFixture();
  try {
    await f.start();
    f.feature.connection("connecting");
    const error = await assertRejects(() =>
      f.feature.reply({
        sessionID: f.request.sessionID,
        requestID: f.request.id,
        optionId: "once",
      }), OperationFailure);
    assertEquals(error.outcome, "unavailable");
    assertEquals(f.rows()[0].outcome, "started");
    f.feature.connection("connected");
    await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
    assertEquals(f.state.sends, 1);
  } finally {
    await f.close();
  }
});

test("pending unknown reply retires and resends atomically while a sibling remains automatic", async () => {
  const f = await unknownFixture();
  f.state.current = () => Promise.resolve([f.request]);
  f.state.reply = () =>
    f.state.sends === 1
      ? Promise.reject(
        new OperationFailure("unknown", "native.unknown", undefined),
      )
      : Promise.resolve();
  try {
    await f.start();
    const sibling = { ...f.request, id: "sibling" };
    f.state.rows = [f.request, sibling];
    f.index.upsert(entry(f.request.sessionID));
    await waitFor(
      () => f.store.confirmed(sibling.sessionID, sibling.id),
      Boolean,
    );
    assertEquals(f.manual(), [], "Sibling scans cannot force manual fallback");
    await waitFor(
      () => f.store.confirmed(f.request.sessionID, f.request.id),
      Boolean,
    );
    const rows = f.rows().filter((r) => r.requestID === f.request.id);
    assertEquals(rows.map((r) => r.outcome), ["confirmed", "failed"]);
    assertEquals(
      JSON.parse(rows[1].failure!).code,
      "permission.unconfirmed-retry",
    );
    assertEquals(f.state.sends, 3);
  } finally {
    await f.close();
  }
});

for (const mode of ["exhausted", "no-option", "policy-off"] as const) {
  test(`pending unknown reconciliation terminates ${mode} without stuck starts`, async () => {
    const f = await unknownFixture();
    f.state.current = () =>
      Promise.resolve([{
        ...f.request,
        ...(mode === "no-option" ? { options: [] } : {}),
      }]);
    try {
      await f.start();
      if (mode === "policy-off") f.store.setAuto(f.request.sessionID, false);
      await waitFor(
        () => f.rows(),
        (rows) => rows.every((r) => r.outcome === "failed") && rows.length > 0,
      );
      const rows = f.rows();
      assertEquals(f.state.sends, mode === "exhausted" ? 3 : 1);
      assertEquals(
        JSON.parse(rows[0].failure!).code,
        mode === "policy-off"
          ? "permission.unconfirmed-policy-off"
          : "permission.still-pending",
      );
      if (mode === "policy-off") {
        f.state.reply = () => Promise.resolve();
        f.store.setAuto(f.request.sessionID, true);
        await waitFor(
          () => f.store.confirmed(f.request.sessionID, f.request.id),
          Boolean,
        );
        assertEquals(f.state.sends, 2);
      } else assertEquals(f.manual(), [f.request.id]);
    } finally {
      await f.close();
    }
  });
}

test("connected probe errors exhaust three probes but preserve the automatic started fence", async () => {
  const f = await unknownFixture();
  f.state.current = () => Promise.reject(new Error("inventory offline"));
  try {
    await f.start();
    await waitFor(f.manual, (keys) => keys.length === 1);
    assertEquals([f.state.sends, f.state.probes], [1, 3]);
    assertEquals(f.rows().map((r) => r.outcome), ["started"]);
  } finally {
    await f.close();
  }
});

for (const rapid of [false, true]) {
  test(`disconnect-aborted probes preserve budget and resume: rapid=${rapid}`, async () => {
    const f = await unknownFixture();
    const reads: ReturnType<
      typeof Promise.withResolvers<PermissionRequest[]>
    >[] = [];
    f.state.current = () => {
      const read = Promise.withResolvers<PermissionRequest[]>();
      reads.push(read);
      return read.promise;
    };
    try {
      await f.start();
      for (let n = 0; n < 4; n++) {
        await waitFor(() => reads.length, (count) => count === n + 1);
        f.feature.connection("connecting");
        if (rapid) f.feature.connection("connected");
        reads[n].reject(new Error("disconnect aborted"));
        await tick();
        assertEquals(f.manual(), []);
        if (!rapid) f.feature.connection("connected");
      }
      await waitFor(() => reads.length, (n) => n === 5);
      reads[4].reject(new Error("first connected failure"));
      await waitFor(() => reads.length, (n) => n === 6);
      reads[5].reject(new Error("second connected failure"));
      await waitFor(() => reads.length, (n) => n === 7);
      assertEquals(f.manual(), []);
      reads[6].resolve([]);
      await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
      assertEquals(f.state.sends, 1);
    } finally {
      for (const read of reads) read.resolve([]);
      await f.close();
    }
  });
}

for (const phase of ["scheduled", "in-flight"] as const) {
  test(`manual takeover cancels ${phase} reconciliation without late confirmation races`, async () => {
    const f = await unknownFixture();
    const read = Promise.withResolvers<PermissionRequest[]>();
    f.state.current = () => read.promise;
    f.state.reply = (automatic) =>
      automatic
        ? Promise.reject(
          new OperationFailure("unknown", "native.unknown", undefined),
        )
        : Promise.resolve();
    try {
      await f.start();
      if (phase === "in-flight") {
        await waitFor(() => f.state.probes, (n) => n === 1);
      }
      await f.feature.reply({
        sessionID: f.request.sessionID,
        requestID: f.request.id,
        optionId: "once",
      });
      read.resolve([]);
      await tick();
      assertEquals(f.rows().map((r) => [r.source, r.outcome]), [
        ["manual", "confirmed"],
        ["auto", "failed"],
      ]);
      assertEquals(
        JSON.parse(f.rows()[1].failure!).code,
        "permission.superseded-manual",
      );
      assertEquals(f.state.sends, 2);
    } finally {
      read.resolve([]);
      await f.close();
    }
  });
}

for (const outcome of ["throws", "epoch", "present", "absent"] as const) {
  test(`resend refused-missing verification fails closed unless same-owner absence: ${outcome}`, async () => {
    const f = await unknownFixture();
    const verification = Promise.withResolvers<PermissionRequest[]>();
    f.state.reply = () =>
      Promise.reject(
        f.state.sends === 1
          ? new OperationFailure("unknown", "native.unknown", undefined)
          : new OperationFailure(
            "rejected",
            "permission.inventory-changed",
            undefined,
            { status: 404 },
          ),
      );
    f.state.current = () =>
      f.state.probes === 1
        ? Promise.resolve([f.request])
        : verification.promise;
    try {
      await f.start();
      await waitFor(() => f.state.probes, (n) => n === 2);
      if (outcome === "epoch") {
        f.feature.connection("connecting");
        f.feature.connection("connected");
      }
      if (outcome === "throws") verification.reject(new Error("read lost"));
      else verification.resolve(outcome === "present" ? [f.request] : []);
      if (outcome !== "absent") {
        await waitFor(f.manual, (keys) => keys.length === 1);
      } else await tick();
      assertEquals(f.manual(), outcome === "absent" ? [] : [f.request.id]);
      assertEquals(f.rows().map((r) => r.outcome), ["failed", "failed"]);
      // Attempt suppression must survive failed/drifting proof; proven absence
      // releases it, so only that case permits the same identity to be discovered.
      f.state.rows = [f.request];
      f.state.reply = () => Promise.resolve();
      f.index.upsert(entry(f.request.sessionID));
      if (outcome === "absent") {
        await waitFor(() => f.state.sends, (n) => n === 3);
      } else {
        await tick();
        assertEquals(f.state.sends, 2);
      }
    } finally {
      verification.resolve([]);
      await f.close();
    }
  });
}

for (
  const outcome of [
    "transient",
    "exhausted",
    "unavailable",
    "policy-off",
  ] as const
) {
  test(`resend observation/admission race: ${outcome}`, async () => {
    const f = await unknownFixture();
    let observations = 0;
    f.capability.pendingReply = {
      identify: (id) => ({
        requestID: id,
        sessionID: f.request.sessionID,
        directory: "/owned",
      }),
      observed: () => {
        observations++;
        if (observations === 1) return f.request;
        if (
          outcome === "exhausted" ||
          outcome === "transient" && observations === 2
        ) return;
        if (observations === 2 && outcome === "unavailable") {
          f.feature.connection("connecting");
        }
        if (observations === 2 && outcome === "policy-off") {
          f.store.setAuto(f.request.sessionID, false);
        }
        return f.request;
      },
      current: () => Promise.resolve(f.request),
      terminal: () => Promise.resolve(undefined),
    };
    f.state.current = () => Promise.resolve([f.request]);
    f.state.reply = () =>
      f.state.sends === 1
        ? Promise.reject(
          new OperationFailure("unknown", "native.unknown", undefined),
        )
        : Promise.resolve();
    try {
      await f.start();
      if (outcome === "exhausted") {
        await waitFor(f.manual, (keys) => keys.length === 1);
        assertEquals([f.state.probes, f.state.sends, f.rows()[0].outcome], [
          3,
          1,
          "started",
        ]);
      } else if (outcome === "policy-off") {
        await waitFor(() => f.rows()[0].outcome, (s) => s === "failed");
        assertEquals(
          JSON.parse(f.rows()[0].failure!).code,
          "permission.unconfirmed-policy-off",
        );
        f.store.setAuto(f.request.sessionID, true);
        await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
      } else {
        if (outcome === "unavailable") {
          await waitFor(() => observations, (n) => n === 2);
          assertEquals(f.rows().map((r) => r.outcome), ["started"]);
          assertEquals(f.manual(), []);
          f.feature.connection("connected");
        }
        await waitFor(() => f.rows()[0].outcome, (s) => s === "confirmed");
        assertEquals(f.state.sends, 2);
        assertEquals(f.manual(), []);
      }
    } finally {
      await f.close();
    }
  });
}

test("exact retry admission rolls retirement back on failed insert and preserves unrelated starts", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), request = recoveryRequest();
  const activity = recoveryActivity(request);
  try {
    const old = store.start(activity, ["old-root"]);
    const changes: PermissionChange[] = [];
    store.listen((change) => changes.push(change));
    const insert = store.start.bind(store);
    store.start = () => {
      throw new Error("failed insert");
    };
    assertThrows(
      () =>
        beginApprovalActivity(store, {
          activity,
          ancestors: ["new-root"],
          retireAutoID: old,
        }),
      Error,
      "failed insert",
    );
    assertEquals(changes, []);
    assertEquals(
      store.list([request.sessionID], undefined, 10)[0].outcome,
      "started",
    );
    store.start = insert;
    const admitted = beginApprovalActivity(store, {
      activity,
      ancestors: ["new-root"],
      retireAutoID: old,
    });
    assertEquals(admitted.state, "started");
    assertEquals(changes.length, 1);
    assert(changes[0].kind === "activity");
    assertEquals(
      [...changes[0].sessions].sort(),
      ["new-root", "old-root", request.sessionID].sort(),
    );
    const rows = store.list([request.sessionID], undefined, 10);
    assertEquals(rows.map((r) => r.outcome), ["started", "failed"]);
    assertEquals(
      JSON.parse(rows[1].failure!).code,
      "permission.unconfirmed-retry",
    );
    const unrelated = store.start(activity);
    assertEquals(
      beginApprovalActivity(store, {
        activity,
        ancestors: [],
        retireAutoID: unrelated + 1,
      }).state,
      "unconfirmed",
    );
    assertEquals(
      store.list([request.sessionID], undefined, 10).filter((r) =>
        r.outcome === "started"
      ).length,
      2,
    );
  } finally {
    await db.close();
  }
});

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
