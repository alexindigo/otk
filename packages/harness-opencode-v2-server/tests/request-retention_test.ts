// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  legacyRecordStorage,
  testPluginRecords,
} from "../../../tests/support/record-storage.ts";
import { resources, tempDir, test } from "../../../tests/support/resources.ts";
import { HelperEdges } from "../helper-edges.ts";
import { opencodeV2SessionID as ids } from "../ids.ts";
import {
  decodeIndexEntry,
  encodeIndexPointer,
  MAX_SETTLED_REQUESTS,
  positionOrder,
  type RequestPosition,
  V2RequestRetention,
} from "../request-retention.ts";

test("V2 contract storage opens existing instance records without rewriting them and retires only the selected records", async () => {
  const root = await tempDir("v2-contract-storage-");
  const { store, close } = testPluginRecords(root);
  resources().defer("retained storage", close);
  const instance = { id: "old", pluginNamespace: "frozen" };
  const legacy = store.scopeInstance(instance);
  const isolated = store.scopeInstance({ id: "new" });
  const parent = ids.encode("ses_legacy-parent");
  const child = ids.encode("ses_legacy-child");
  const identity = `requests/identity/${parent}/one`;
  const helper = `helper-edges/1/${parent}/message%2Fone/call%2Fone`;
  const archived = `helper-edges/1/${parent}/message%2Ftwo/call%2Fone`;
  const saved = JSON.stringify({
    sessionID: parent,
    id: "one",
    version: 1,
    request: { title: "Previously retained" },
  });
  legacy.set("requests/schema", "1");
  legacy.set(identity, saved);
  legacy.set(helper, child);
  legacy.set(archived, child);
  isolated.set(helper, "unrelated instance");
  const storage = legacyRecordStorage(legacy);
  const requests = new V2RequestRetention(() => storage);
  const edges = new HelperEdges((cause) => {
    throw cause;
  }, () => storage);
  await requests.initialize();
  assertEquals(
    (await requests.get(parent, "one"))?.request?.title,
    "Previously retained",
  );
  assertEquals(await edges.child(parent, "message/one", "call/one"), child);
  await Promise.all([requests.close(), edges.close()]);
  assertEquals(legacy.get(identity), saved);
  assertEquals(legacy.get(helper), child);
  await requests.initialize();
  await edges.retire(parent, "message/one", "call/one");
  assertEquals(legacy.get(helper), undefined);
  assertEquals(legacy.get(archived), child);
  await edges.retire(parent);
  await requests.remove(parent);
  assertEquals(legacy.get(archived), undefined);
  assertEquals(legacy.get(identity), undefined);
  assertEquals(legacy.get("requests/schema"), "1");
  assertEquals(isolated.get(helper), "unrelated instance");
});

test("V2 placement revision is durable and changes only when an existing index position changes", async () => {
  const root = await tempDir("v2-request-revision-"), sid = "revision/session";
  let db = testPluginRecords(root);
  const revision = (owner: V2RequestRetention) => owner.revision(sid);
  try {
    const own = db.store.scope("opencode-v2-server"),
      port = legacyRecordStorage(own),
      owner = new V2RequestRetention(() => port);
    await owner.initialize();
    assertEquals(await revision(owner), 0);
    const value = {
      id: "one",
      sessionID: sid,
      outcome: {
        id: "request:one",
        sessionID: sid,
        role: "context" as const,
        time: { created: 50 },
        parts: [],
      },
      position: { after: null, rank: 0, basis: "pending" as const },
    };
    await owner.put(value);
    assertEquals(
      await revision(owner),
      0,
      "Insertion needs no placement reset",
    );
    await owner.put({
      ...value,
      request: { title: "Body only" },
      position: { after: null, rank: 0, basis: "clock" },
    });
    assertEquals(
      await revision(owner),
      0,
      "An unchanged physical index remains usable",
    );
    await owner.put({
      ...value,
      position: { after: 7, rank: 1, basis: "lookup" },
    });
    assertEquals(await revision(owner), 1);
    await owner.put({
      ...value,
      position: { after: 7, rank: 1, basis: "stream" },
    });
    assertEquals(
      await revision(owner),
      1,
      "Evidence strengthening does not move a position",
    );
    await owner.close();
    await db.close();
    db = testPluginRecords(root);
    const reopenedPort = legacyRecordStorage(
      db.store.scope("opencode-v2-server"),
    );
    const reopened = new V2RequestRetention(() => reopenedPort);
    await reopened.initialize();
    assertEquals(await revision(reopened), 1);
    await reopened.retire(sid, 7);
    assertEquals(await revision(reopened), 2);
    await reopened.close();
  } finally {
    await db.close();
  }
});

test("V2 request schema survives SQLite reopen and identical hostile-plugin names remain isolated", async () => {
  const root = await tempDir("v2-request-retention-");
  let db = testPluginRecords(root);
  try {
    const storage = db.store,
      own = storage.scope("opencode-v2-server"),
      other = storage.scope("fake-plugin"),
      port = legacyRecordStorage(own),
      retention = new V2RequestRetention(() => port);
    other.set("requests/schema", "incompatible fake schema");
    await retention.initialize();
    for (let index = 0; index < 35; index++) {
      const id = `request:${String(index).padStart(3, "0")}`;
      await retention.put({
        sessionID: "session/one",
        id,
        request: { title: `Question ${index}` },
        outcome: {
          id,
          sessionID: "session/one",
          role: "context",
          time: { created: index },
          parts: [],
        },
        position: { after: 100 - index, rank: 1, basis: "stream" },
      });
    }
    const entries = own.scan({ prefix: "requests/", limit: 100 });
    for (const entry of entries) {
      if (entry.key !== "requests/schema") {
        other.set(entry.key, "hostile value with exactly the same key");
      }
    }
    await retention.close();
    await db.close();
    db = testPluginRecords(root);
    const scopes = db.store,
      scope = legacyRecordStorage(scopes.scope("opencode-v2-server"));
    const limits: number[] = [];
    const reopened = new V2RequestRetention(() => ({
      ...scope,
      scan(input, call) {
        limits.push(input.limit!);
        return scope.scan(input, call);
      },
    }));
    await reopened.initialize();
    const ids: string[] = [];
    let edge: { created: number; id: string } | undefined;
    for (;;) {
      const page = await reopened.page("session/one", edge, 10);
      if (!page.length) break;
      ids.push(...page.map((row) => row.id));
      const last = page.at(-1)!;
      edge = { created: last.time.created, id: last.id };
    }
    assertEquals(
      ids,
      Array.from(
        { length: 35 },
        (_, i) => `request:${String(34 - i).padStart(3, "0")}`,
      ),
    );
    assertEquals(limits.every((limit) => limit === 10), true);
    const ordered = await reopened.page(
      "session/one",
      undefined,
      10,
      "sequence",
    );
    assertEquals(
      ordered.map((row) => row.id),
      Array.from(
        { length: 10 },
        (_, i) => `request:${String(i).padStart(3, "0")}`,
      ),
    );
    assertEquals(
      (await reopened.page(
        "session/one",
        {
          created: ordered[9].time.created,
          id: ordered[9].id,
          order: ordered[9].sourceOrder,
        },
        10,
        "sequence",
      ))[0].id,
      "request:010",
    );
    assertEquals(
      (await reopened.get("session/one", "request:000"))?.request?.title,
      "Question 0",
    );
    assertEquals(
      scopes.scope("fake-plugin").get("requests/schema"),
      "incompatible fake schema",
    );
    await reopened.remove("session/one");
    assertEquals(await reopened.page("session/one", undefined, 10), []);
    assertEquals(
      scopes.scope("fake-plugin").get(entries[0].key),
      "hostile value with exactly the same key",
    );
    const wrongPort = legacyRecordStorage(scopes.scope("fake-plugin"));
    const invalid = new V2RequestRetention(() => wrongPort);
    await assertRejects(
      () => invalid.initialize(),
      Error,
      "Unsupported V2 request schema",
    );
  } finally {
    await db.close();
  }
});
test("V2 observation positions rank within a native sequence gap, bound pages, keep clock fallbacks and retire at a revert boundary", async () => {
  const retention = new V2RequestRetention(), sid = "session/two";
  const put = (id: string, created: number, position: RequestPosition) =>
    retention.put({
      sessionID: sid,
      id,
      outcome: {
        id: `request:${id}`,
        sessionID: sid,
        role: "context",
        time: { created },
        parts: [],
      },
      position,
    });
  // Three settlements with no native message between them share sequence 7.
  for (const [index, id] of ["a", "b", "c"].entries()) {
    assertEquals(await retention.rank(sid, 7), index + 1);
    await put(id, 900 - index, { after: 7, rank: index + 1, basis: "stream" });
  }
  await put("d", 5, { after: 3, rank: 1, basis: "lookup" });
  await put("e", 50, { after: null, rank: 0, basis: "clock" });
  await put("f", 60, { after: null, rank: 0, basis: "pending" });
  const orders = (await retention.page(sid, undefined, 10, "sequence")).map(
    (m) => [m.id, m.sourceOrder],
  );
  assertEquals(orders, [
    ["request:c", 7 + 3 / 4],
    ["request:b", 7 + 2 / 3],
    ["request:a", 7.5],
    ["request:d", 3.5],
  ]);
  // Strictly between native 7 and 8, never equal to a native sequence.
  assertEquals(
    positionOrder({ after: 7, rank: 1, basis: "stream" })! > 7 &&
      positionOrder({ after: 7, rank: 99, basis: "stream" })! < 8,
    true,
  );
  const ids = async (order: number) =>
    (await retention.page(sid, { created: 0, id: "", order }, 10, "sequence"))
      .map((m) => m.id);
  assertEquals(await ids(8), [
    "request:c",
    "request:b",
    "request:a",
    "request:d",
  ]);
  assertEquals(await ids(7), ["request:d"]);
  assertEquals(await ids(7 + 2 / 3), ["request:a", "request:d"]);
  assertEquals(await ids(1), []);
  // No sequence evidence: clock placement only, and nothing is lost.
  assertEquals(
    (await retention.page(sid, undefined, 10, "unanchored")).map((m) => m.id),
    ["request:f", "request:e"],
  );
  assertEquals((await retention.page(sid, undefined, 10)).length, 6);
  // Moving a provisional position re-indexes it without duplicates.
  await put("d", 5, { after: 4, rank: 1, basis: "stream" });
  assertEquals(await ids(5), ["request:d"]);
  assertEquals(await retention.cutoff(sid, 6), 6);
  assertEquals(await retention.retire(sid, (await retention.cutoff(sid))!), 3);
  assertEquals(await retention.get(sid, "a"), undefined);
  assertEquals(
    (await retention.page(sid, undefined, 10, "sequence")).map((m) => m.id),
    ["request:d"],
  );
  assertEquals(await retention.cutoff(sid, null), undefined);
  await retention.remove(sid);
  assertEquals(await retention.page(sid, undefined, 10), []);
});

test("V2RequestRetention deduplicates index payloads, reads legacy full-JSON entries, and prunes beyond maxSettled", async () => {
  const root = await tempDir("v2-request-retention-bounds-");
  const { store, close } = testPluginRecords(root);
  resources().defer("bounded retention storage", close);
  assertEquals(MAX_SETTLED_REQUESTS, 5000);
  assertEquals(encodeIndexPointer("req1"), '{"ref":"req1"}');
  assertEquals(
    encodeIndexPointer("req1", 7.5),
    '{"ref":"req1","sourceOrder":7.5}',
  );
  const scope = store.scope("opencode-v2-server");
  const storage = legacyRecordStorage(scope);
  const retention = new V2RequestRetention(() => storage, 3);
  await retention.initialize();
  const largePayload = "x".repeat(400);
  for (let i = 1; i <= 5; i++) {
    const id = `r${i}`;
    await retention.put({
      sessionID: "s-cap",
      id,
      outcome: {
        id: `request:${id}`,
        sessionID: "s-cap",
        role: "context",
        time: { created: i * 10 },
        parts: [{
          kind: "text",
          id: `p-${i}-${largePayload}`,
          synthetic: false,
          text: "",
        }],
      },
      position: { after: i, rank: 1, basis: "stream" },
    });
  }
  // Index rows store thin pointers rather than duplicating the large payload.
  const timelineRows = scope.scan({
    prefix: "requests/timeline/s-cap/",
    limit: 10,
  });
  assertEquals(timelineRows.length, 3);
  for (const row of timelineRows) {
    assertEquals(row.value.includes(largePayload), false);
  }
  const sequenceRows = scope.scan({
    prefix: "requests/sequence/s-cap/",
    limit: 10,
  });
  assertEquals(sequenceRows.length, 3);
  for (const row of sequenceRows) {
    assertEquals(row.value.includes(largePayload), false);
  }
  // Oldest two settled requests (r1, r2) were pruned; newest three remain.
  assertEquals(
    (await retention.page("s-cap", undefined, 10)).map((m) => m.id),
    ["request:r5", "request:r4", "request:r3"],
  );
  assertEquals(await retention.get("s-cap", "r1"), undefined);
  assertEquals(await retention.get("s-cap", "r2"), undefined);

  // Legacy full-JSON index entries continue decoding seamlessly.
  const legacy = {
    id: "request:legacy",
    sessionID: "s-legacy",
    role: "context" as const,
    time: { created: 99 },
    parts: [],
  };
  assertEquals(
    decodeIndexEntry(JSON.stringify(legacy), () => undefined),
    legacy,
  );
});

test("V2 queues rank allocation with each atomic placement", async () => {
  const requests = new V2RequestRetention(), sessionID = "same/gap";
  const placements = await Promise.all(
    ["first", "second"].map((id) =>
      requests.put({
        id,
        sessionID,
        outcome: {
          id: `request:${id}`,
          sessionID,
          role: "context",
          time: { created: 1 },
          parts: [],
        },
        position: { after: 7, rank: 0, basis: "stream" },
      })
    ),
  );
  assertEquals(placements.map(({ rank }) => rank), [1, 2]);
  assertEquals(
    (await requests.page(sessionID, undefined, 10, "sequence")).map(({ id }) =>
      id
    ),
    ["request:second", "request:first"],
  );
});
