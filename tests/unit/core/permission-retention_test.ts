// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  OtkDb,
  type PermissionActivityPruneOptions,
  permissionMigrations,
  PermissionStore,
} from "@otk/store";
import {
  type IndexEntry,
  OperationFailure,
  type PermissionRequest,
  type PermissionsCapability,
} from "@otk/protocol";
import {
  PermissionFeature,
  type PermissionRetentionOptions,
} from "../../../core/features/approvals.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { standardPermissionOptions } from "../../fixtures/permission-options.ts";
import { fixture } from "../../support/config.ts";
import { waitFor } from "../../support/wait-for.ts";
import { test } from "../../support/resources.ts";

const session = "tstv1-retention";

function entry(
  id: string,
  permissions: number,
  fresh?: boolean,
  keys: string[] = [],
): IndexEntry {
  return {
    id,
    directory: "/owned",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "busy",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions,
      childPermissions: 0,
      questions: 0,
      childQuestions: 0,
    },
    ...(fresh !== undefined && {
      activity: { permissions: { fresh, keys } },
    }),
  };
}

function request(id: string): PermissionRequest {
  return {
    id,
    sessionID: session,
    kind: "bash",
    title: "bash",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    time: 1,
    detail: { kind: "bash", command: "true" },
  };
}

async function setup(capability?: PermissionsCapability) {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const clock = { time: 0 };
  const store = new PermissionStore(db, () => clock.time);
  const index = new IndexStore();
  const feature = new PermissionFeature(store, index, capability);
  return {
    db,
    clock,
    store,
    index,
    feature,
    async close() {
      feature.close();
      await db.close();
    },
  };
}

function settled(
  store: PermissionStore,
  requestID: string,
  sessionID = session,
) {
  const id = store.start({
    session: sessionID,
    requestID,
    request: "{}",
    reply: "once",
    source: "auto",
  });
  store.finish(id, { outcome: "confirmed" });
  return id;
}

async function sweep(
  feature: PermissionFeature,
  store: PermissionStore,
  options: PermissionRetentionOptions = {},
  observe?: (options: PermissionActivityPruneOptions) => void,
) {
  const done = Promise.withResolvers<void>();
  const prune = store.pruneSettledActivityBatch.bind(store);
  const calls: PermissionActivityPruneOptions[] = [];
  store.pruneSettledActivityBatch = (input) => {
    calls.push(input);
    observe?.(input);
    const result = prune(input);
    if (result.done) done.resolve();
    return result;
  };
  feature.startRetention({
    initialDelayMs: 0,
    intervalMs: 600_000,
    yieldMs: 1,
    batchSize: 2,
    maxAgeMs: 1000,
    now: () => 2000,
    onError: done.reject,
    ...options,
  });
  try {
    await done.promise;
    return calls;
  } finally {
    store.pruneSettledActivityBatch = prune;
  }
}

test("permission retention protects fresh asking keys and fails closed for stale or missing inventories", async () => {
  const f = await setup();
  try {
    f.index.upsert(entry(session, 1, true, ["live"]));
    f.index.upsert(entry("tstv1-stale", 1, false, ["known"]));
    f.index.upsert(entry("tstv1-missing", 1));
    f.index.upsert({
      ...entry("tstv1-authority", 1, true, ["known"]),
      activityAuthority: "stale",
    });
    settled(f.store, "live");
    settled(f.store, "settled");
    settled(f.store, "unknown", "tstv1-stale");
    settled(f.store, "unknown", "tstv1-missing");
    settled(f.store, "unknown", "tstv1-authority");
    const calls = await sweep(f.feature, f.store);
    assert(calls[0].excludeRequests?.has(JSON.stringify([session, "live"])));
    assertEquals([...calls[0].excludeSessions!].sort(), [
      "tstv1-authority",
      "tstv1-missing",
      "tstv1-stale",
    ]);
    assertEquals(
      f.store.list([session], undefined, 10).map((r) => r.requestID),
      ["live"],
    );
    for (const id of ["tstv1-stale", "tstv1-missing", "tstv1-authority"]) {
      assertEquals(f.store.list([id], undefined, 10).length, 1);
    }
  } finally {
    await f.close();
  }
});

test("permission retention excludes reconciling unknown replies after other pending worksets clear", async () => {
  let pending = [request("unknown")], lists = 0;
  const f = await setup({
    listPermissions: () => {
      lists++;
      return Promise.resolve(pending);
    },
    currentPermissions: () => Promise.resolve(pending),
    replyPermission: () =>
      Promise.reject(
        new OperationFailure("unknown", "native.unknown", undefined),
      ),
  });
  try {
    f.index.upsert(entry(session, 0));
    f.store.setAuto(session, true);
    await waitFor(() => f.store.unconfirmed(session, "unknown"), Boolean);
    await new Promise((resolve) => setTimeout(resolve, 0));
    pending = [];
    f.index.upsert(entry(session, 0));
    await waitFor(() => lists, (n) => n === 2);
    f.feature.connection("connecting");
    assertEquals([...f.feature.pendingSessions()], []);
    assertEquals(f.feature.hasPendingForInstance("host"), true);
    settled(f.store, "unrelated");
    const calls = await sweep(f.feature, f.store);
    assert(calls[0].excludeRequests?.has(JSON.stringify([session, "unknown"])));
    assertEquals(
      f.store.list([session], undefined, 10).map((r) => r.requestID),
      ["unknown"],
    );
  } finally {
    await f.close();
  }
});

test("permission retention uses pending request identities after asking attention disappears", async () => {
  const f = await setup({
    listPermissions: () => Promise.resolve([request("pending")]),
    replyPermission: () => Promise.resolve(),
  });
  try {
    f.index.upsert(entry(session, 0));
    settled(f.store, "pending");
    settled(f.store, "settled");
    let listed = false;
    const states = f.store.states.bind(f.store);
    f.store.states = (...args) => {
      listed = true;
      return states(...args);
    };
    f.store.setAuto(session, true);
    await waitFor(() => listed, Boolean);
    f.store.setAuto(session, false);
    const calls = await sweep(f.feature, f.store);
    assertEquals([...f.feature.pendingSessions()], []);
    assert(calls[0].excludeRequests?.has(JSON.stringify([session, "pending"])));
    assertEquals(
      f.store.list([session], undefined, 10).map((r) => r.requestID),
      ["pending"],
    );
  } finally {
    await f.close();
  }
});

test("permission retention includes manual flights even without an asking or policy inventory", async () => {
  const ack = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const f = await setup({
    listPermissions: () => Promise.resolve([request("flight")]),
    replyPermission: () => {
      sent.resolve();
      return ack.promise;
    },
  });
  let reply: Promise<void> | undefined;
  try {
    reply = f.feature.reply({
      sessionID: session,
      requestID: "flight",
      optionId: "once",
    });
    await sent.promise;
    settled(f.store, "unrelated");
    const calls = await sweep(f.feature, f.store);
    assertEquals([...f.feature.pendingSessions()], []);
    assert(calls[0].excludeRequests?.has(JSON.stringify([session, "flight"])));
    assertEquals(
      f.store.list([session], undefined, 10).map((r) => r.requestID),
      ["flight"],
    );
  } finally {
    ack.resolve();
    await reply;
    await f.close();
  }
});

test("permission retention includes unavailable retries and manual fallback after pending scans clear", async () => {
  for (const outcome of ["unavailable", "rejected"] as const) {
    let pending = [request(outcome)];
    const f = await setup({
      listPermissions: () => Promise.resolve(pending),
      replyPermission: () =>
        Promise.reject(
          new OperationFailure(outcome, "fixture", new Error("fixture")),
        ),
    });
    try {
      f.index.upsert(entry(session, 0));
      f.store.setAuto(session, true);
      await waitFor(
        () => f.store.list([session], undefined, 10),
        (rows) => rows.some((r) => r.outcome === "failed"),
      );
      pending = [];
      f.store.setAuto(session, false);
      let cleared = false;
      const states = f.store.states.bind(f.store);
      f.store.states = (...args) => {
        cleared = true;
        return states(...args);
      };
      f.store.setAuto(session, true);
      await waitFor(() => cleared, Boolean);
      f.feature.connection("reconnecting");
      const calls = await sweep(f.feature, f.store);
      assert(calls[0].excludeRequests?.has(JSON.stringify([session, outcome])));
      assertEquals(f.store.list([session], undefined, 10).length, 1);
      if (outcome === "rejected") {
        assertEquals(f.feature.manualPermissionKeys(session, [outcome]), [
          outcome,
        ]);
      }
    } finally {
      await f.close();
    }
  }
});

test("permission retention gates count pruning on owner readiness and the minimum count age", async () => {
  for (const ready of [false, true]) {
    const f = await setup({
      listPermissions: () => Promise.resolve([]),
      replyPermission: () => Promise.resolve(),
    });
    try {
      f.feature.connection(ready ? "connected" : "connecting");
      f.clock.time = 0;
      settled(f.store, "age-expired");
      f.clock.time = 4_000_000;
      settled(f.store, "count-old");
      f.clock.time = 8_000_000;
      settled(f.store, "count-recent");
      const calls = await sweep(f.feature, f.store, {
        now: () => 8_001_000,
        maxAgeMs: 8_000_000,
        keepLatest: 0,
      });
      assertEquals(calls[0].allowCountPrune, ready);
      assertEquals(
        calls[0].minCountAgeBeforeTimeMs,
        8_001_000 - 60 * 60 * 1000,
      );
      assertEquals(
        f.store.list([session], undefined, 10).map((r) => r.requestID),
        ready ? ["count-recent"] : ["count-recent", "count-old"],
      );
    } finally {
      await f.close();
    }
  }
});

test("permission retention yields between bounded pages and re-reads live exclusions each turn", async () => {
  const f = await setup();
  try {
    for (let i = 0; i < 5; i++) settled(f.store, `old-${i}`);
    let between = false;
    const calls = await sweep(f.feature, f.store, {}, (input) => {
      if (input.beforeID === Number.MAX_SAFE_INTEGER) {
        setTimeout(() => {
          between = true;
          f.index.upsert(entry(session, 1, true, ["old-0"]));
        }, 0);
      } else assertEquals(between, true);
    });
    assertEquals(calls.map((c) => c.beforeID), [Number.MAX_SAFE_INTEGER, 4, 2]);
    assertEquals(calls.map((c) => c.seenBefore), [0, 0, 0]);
    assertEquals(
      f.store.list([session], undefined, 10).map((r) => r.requestID),
      ["old-0"],
    );
  } finally {
    await f.close();
  }
});

test("permission retention close cancels initial and between-batch timers synchronously and start is idempotent", async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.store.pruneSettledActivityBatch = () => {
      calls++;
      throw new Error("closed");
    };
    f.feature.startRetention({ initialDelayMs: 0 });
    f.feature.startRetention({ initialDelayMs: 0 });
    f.feature.close();
    f.feature.startRetention({ initialDelayMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(calls, 0);
  } finally {
    await f.close();
  }
  const next = await setup();
  try {
    settled(next.store, "first");
    settled(next.store, "second");
    const done = Promise.withResolvers<void>();
    const prune = next.store.pruneSettledActivityBatch.bind(next.store);
    let calls = 0;
    next.store.pruneSettledActivityBatch = (input) => {
      calls++;
      const result = prune(input);
      next.feature.close();
      done.resolve();
      return result;
    };
    next.feature.startRetention({
      initialDelayMs: 0,
      batchSize: 1,
      yieldMs: 0,
    });
    await done.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(calls, 1);
  } finally {
    await next.close();
  }
});

test("permission retention reports errors and clears the scheduled retry on close", async () => {
  const f = await setup();
  try {
    const failure = new Error("storage busy");
    const reported = Promise.withResolvers<unknown>();
    f.store.pruneSettledActivityBatch = () => {
      throw failure;
    };
    f.feature.startRetention({
      initialDelayMs: 0,
      onError: reported.resolve,
    });
    assertEquals(await reported.promise, failure);
    f.feature.close();
  } finally {
    await f.close();
  }
});

test("permission retention rejects invalid policy and timer options before scheduling", async () => {
  const f = await setup();
  try {
    for (
      const options of [
        { batchSize: 0 },
        { keepLatest: -1 },
        { maxAgeMs: -1 },
        { initialDelayMs: -1 },
        { intervalMs: Infinity },
        { yieldMs: 0.5 },
        { minAgeForCountPruneMs: -1 },
      ]
    ) assertThrows(() => f.feature.startRetention(options), TypeError);
  } finally {
    await f.close();
  }
});
