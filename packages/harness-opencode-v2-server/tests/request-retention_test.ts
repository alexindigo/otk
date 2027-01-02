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
  adjustMigrationSettledCount,
  candidateIndexRecordIds,
  canPruneSettledInline,
  compareStorageKeys,
  decodeIndexEntry,
  encodeIndexPointer,
  isValidIdentityRow,
  MAX_SETTLED_REQUESTS,
  migrationRetryDelayMs,
  nextMigrationPhase,
  parseIndexKey,
  parseMigrationState,
  parseSettledKey,
  positionOrder,
  type RequestPosition,
  V2RequestRetention,
} from "../request-retention.ts";

function isThinIndexPointer(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const keys = Object.keys(parsed);
    if (typeof parsed.ref !== "string" || !parsed.ref) return false;
    if (keys.length === 1) return true;
    return keys.length === 2 && typeof parsed.sourceOrder === "number" &&
      Number.isFinite(parsed.sourceOrder);
  } catch {
    return false;
  }
}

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
  resources().defer("requests", () => requests.close());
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
  await requests.migrationDone();
  assertEquals(legacy.get(identity), saved);
  await edges.retire(parent, "message/one", "call/one");
  assertEquals(legacy.get(helper), undefined);
  assertEquals(legacy.get(archived), child);
  await edges.retire(parent);
  await requests.remove(parent);
  assertEquals(legacy.get(archived), undefined);
  assertEquals(legacy.get(identity), undefined);
  assertEquals(legacy.get("requests/schema"), "2");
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

const testAscending = (value: number) =>
  String(Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value))))
    .padStart(16, "0");
const testDescending = (value: number) =>
  String(Number.MAX_SAFE_INTEGER - value).padStart(16, "0");
const testReverseID = (id: string) =>
  Array.from(
    id.split(""),
    (char) => (65535 - char.charCodeAt(0)).toString(16).padStart(4, "0"),
  ).join("") + "ffff";
const testClockKey = (created: number, id: string) =>
  `${testDescending(created)}/${testReverseID(id)}`;
const testSequenceKey = (after: number, rank: number) =>
  `${testDescending(after)}/${testDescending(rank)}`;
const testSettledKey = (sessionID: string, id: string, created: number) =>
  `requests/settled/${testAscending(created)}/${
    encodeURIComponent(sessionID)
  }/${encodeURIComponent(id)}`;
const testIdentityKey = (sessionID: string, id: string) =>
  `requests/identity/${encodeURIComponent(sessionID)}/${
    encodeURIComponent(id)
  }`;
const testIndexKey = (
  kind: "timeline" | "sequence" | "unanchored",
  sessionID: string,
  suffix: string,
) => `requests/${kind}/${encodeURIComponent(sessionID)}/${suffix}`;

function seedLegacySettledRecord(
  scope: ReturnType<ReturnType<typeof testPluginRecords>["store"]["scope"]>,
  options: {
    sessionID: string;
    id: string;
    outcomeID?: string;
    created: number;
    position: RequestPosition;
    payload?: string;
    enrollSettled?: boolean;
  },
) {
  const outcomeID = options.outcomeID ?? `request:${options.id}`;
  const outcome = {
    id: outcomeID,
    sessionID: options.sessionID,
    role: "context" as const,
    time: { created: options.created },
    parts: options.payload
      ? [{
        kind: "text" as const,
        id: `part-${options.id}`,
        synthetic: false,
        text: options.payload,
      }]
      : [],
  };
  const identity = {
    version: 1,
    sessionID: options.sessionID,
    id: options.id,
    request: { title: `Legacy ${options.id}` },
    outcome,
    position: options.position,
  };
  scope.set(
    testIdentityKey(options.sessionID, options.id),
    JSON.stringify(identity),
  );
  scope.set(
    testIndexKey(
      "timeline",
      options.sessionID,
      testClockKey(options.created, outcomeID),
    ),
    JSON.stringify(outcome),
  );
  const order = positionOrder(options.position);
  if (order !== undefined) {
    scope.set(
      testIndexKey(
        "sequence",
        options.sessionID,
        testSequenceKey(options.position.after!, options.position.rank),
      ),
      JSON.stringify({ ...outcome, sourceOrder: order }),
    );
  } else {
    scope.set(
      testIndexKey(
        "unanchored",
        options.sessionID,
        testClockKey(options.created, outcomeID),
      ),
      JSON.stringify(outcome),
    );
  }
  if (options.enrollSettled) {
    scope.set(
      testSettledKey(options.sessionID, options.id, options.created),
      "",
    );
  }
  return { identity, outcome };
}

test("V2RequestRetention pure migration and key helpers handle edge cases directly", () => {
  // compareStorageKeys: UTF-8 byte order (matching SQLite BINARY), not UTF-16 code units.
  assertEquals(compareStorageKeys("a", "b") < 0, true);
  assertEquals(compareStorageKeys("b", "a") > 0, true);
  assertEquals(compareStorageKeys("same", "same"), 0);
  assertEquals(compareStorageKeys("abc", "abcd") < 0, true);
  // In UTF-16, "\u{10000}" (0xD800 0xDC00) < "\uE000" (0xE000).
  // In UTF-8, "\uE000" (0xEE 0x80 0x80) < "\u{10000}" (0xF0 0x90 0x80 0x80).
  assertEquals("\u{10000}" < "\uE000", true);
  assertEquals(compareStorageKeys("\uE000", "\u{10000}") < 0, true);

  // parseSettledKey
  assertEquals(
    parseSettledKey(testSettledKey("ses/a", "req:1/2", 42)),
    { created: 42, sessionID: "ses/a", id: "req:1/2" },
  );
  assertEquals(
    parseSettledKey("requests/other/0000000000000042/s/i"),
    undefined,
  );
  assertEquals(parseSettledKey("requests/settled/notnum/s/i"), undefined);
  assertEquals(
    parseSettledKey("requests/settled/99999999999999999999/s/i"),
    undefined,
  );
  assertEquals(
    parseSettledKey("requests/settled/0000000000000001/%E0%A4%A/i"),
    undefined,
  );
  assertEquals(
    parseSettledKey("requests/settled/0000000000000001//i"),
    undefined,
  );
  assertEquals(
    parseSettledKey("requests/settled/0000000000000001/s/"),
    undefined,
  );

  // parseIndexKey
  assertEquals(
    parseIndexKey("requests/timeline/ses%2Fa/1234/abcd", "timeline"),
    { sessionID: "ses/a", suffix: "1234/abcd" },
  );
  assertEquals(
    parseIndexKey("requests/sequence/s1/999/888", "sequence"),
    { sessionID: "s1", suffix: "999/888" },
  );
  assertEquals(
    parseIndexKey("requests/unanchored/s1/999/888", "unanchored"),
    { sessionID: "s1", suffix: "999/888" },
  );
  assertEquals(
    parseIndexKey("requests/timeline/s1/999", "sequence"),
    undefined,
  );
  assertEquals(
    parseIndexKey("requests/timeline/noslash", "timeline"),
    undefined,
  );
  assertEquals(
    parseIndexKey("requests/timeline//suffix", "timeline"),
    undefined,
  );
  assertEquals(parseIndexKey("requests/timeline/s1/", "timeline"), undefined);
  assertEquals(
    parseIndexKey("requests/timeline/%E0%A4%A/s", "timeline"),
    undefined,
  );

  // candidateIndexRecordIds
  assertEquals(candidateIndexRecordIds(encodeIndexPointer("r1", 3.5)), ["r1"]);
  assertEquals(
    candidateIndexRecordIds(JSON.stringify({ id: "request:r1" })),
    ["r1", "request:r1"],
  );
  assertEquals(
    candidateIndexRecordIds(JSON.stringify({ id: "plain-id" })),
    ["plain-id"],
  );
  assertEquals(candidateIndexRecordIds("{}"), []);
  assertEquals(candidateIndexRecordIds("not-json"), []);

  // parseMigrationState
  assertEquals(parseMigrationState(undefined), undefined);
  assertEquals(
    parseMigrationState(
      JSON.stringify({
        phase: "settled",
        cursor: "requests/settled/0001/s/a",
        settledCount: 7,
      }),
    ),
    { phase: "settled", cursor: "requests/settled/0001/s/a", settledCount: 7 },
  );
  assertEquals(parseMigrationState(JSON.stringify({ phase: "identity" })), {
    phase: "identity",
  });
  assertEquals(parseMigrationState("not-json"), undefined);
  assertEquals(parseMigrationState("[]"), undefined);
  assertEquals(
    parseMigrationState(JSON.stringify({ phase: "unknown" })),
    undefined,
  );
  assertEquals(
    parseMigrationState(JSON.stringify({ phase: "settled", cursor: 123 })),
    undefined,
  );
  assertEquals(
    parseMigrationState(
      JSON.stringify({ phase: "settled", settledCount: -1 }),
    ),
    undefined,
  );
  assertEquals(
    parseMigrationState(
      JSON.stringify({ phase: "settled", settledCount: 1.5 }),
    ),
    undefined,
  );

  // nextMigrationPhase
  assertEquals(nextMigrationPhase("settled"), "identity");
  assertEquals(nextMigrationPhase("identity"), "timeline");
  assertEquals(nextMigrationPhase("timeline"), "sequence");
  assertEquals(nextMigrationPhase("sequence"), "unanchored");
  assertEquals(nextMigrationPhase("unanchored"), undefined);

  // adjustMigrationSettledCount
  const settledState = {
    phase: "settled" as const,
    cursor: "requests/settled/0000000000000200/s/b",
    settledCount: 2,
  };
  assertEquals(
    adjustMigrationSettledCount(
      { phase: "identity", cursor: "requests/identity/s/a" },
      "requests/settled/0000000000000100/s/a",
      1,
    ),
    undefined,
  );
  assertEquals(
    adjustMigrationSettledCount(
      { phase: "settled", settledCount: 0 },
      "requests/settled/0000000000000100/s/a",
      1,
    ),
    undefined,
  );
  assertEquals(
    adjustMigrationSettledCount(
      settledState,
      "requests/settled/0000000000000300/s/c",
      1,
    ),
    undefined,
  );
  assertEquals(
    adjustMigrationSettledCount(
      settledState,
      "requests/settled/0000000000000100/s/a",
      1,
    ),
    { ...settledState, settledCount: 3 },
  );
  assertEquals(
    adjustMigrationSettledCount(
      settledState,
      settledState.cursor,
      -1,
    ),
    { ...settledState, settledCount: 1 },
  );
  assertEquals(
    adjustMigrationSettledCount(
      { ...settledState, settledCount: 0 },
      settledState.cursor,
      -1,
    ),
    { ...settledState, settledCount: 0 },
  );

  // canPruneSettledInline
  assertEquals(canPruneSettledInline("2", undefined), true);
  assertEquals(canPruneSettledInline(undefined, undefined), true);
  assertEquals(canPruneSettledInline("1", undefined), false);
  assertEquals(canPruneSettledInline("1", { phase: "settled" }), false);
  assertEquals(canPruneSettledInline("1", { phase: "identity" }), true);
  assertEquals(canPruneSettledInline("1", { phase: "timeline" }), true);
  assertEquals(canPruneSettledInline("1", { phase: "sequence" }), true);
  assertEquals(canPruneSettledInline("1", { phase: "unanchored" }), true);

  // isValidIdentityRow
  const validRow = { version: 1, sessionID: "s/1", id: "r:1" };
  const validKey = testIdentityKey("s/1", "r:1");
  assertEquals(isValidIdentityRow(validRow, validKey), true);
  assertEquals(isValidIdentityRow(validRow, validKey, "s/1"), true);
  assertEquals(isValidIdentityRow(validRow, validKey, "s/2"), false);
  assertEquals(
    isValidIdentityRow(validRow, testIdentityKey("s/1", "other")),
    false,
  );
  assertEquals(
    isValidIdentityRow({ ...validRow, version: 2 }, validKey),
    false,
  );
  assertEquals(isValidIdentityRow(null, validKey), false);
  assertEquals(isValidIdentityRow([], validKey), false);

  // migrationRetryDelayMs
  assertEquals(migrationRetryDelayMs(0, 100, 30_000), 100);
  assertEquals(migrationRetryDelayMs(1, 100, 30_000), 200);
  assertEquals(migrationRetryDelayMs(2, 100, 30_000), 400);
  assertEquals(migrationRetryDelayMs(20, 100, 30_000), 30_000);
  assertEquals(migrationRetryDelayMs(-3, 100, 30_000), 100);
  assertEquals(migrationRetryDelayMs(10_000, 0, 30_000), 0);
  assertEquals(migrationRetryDelayMs(0, 100, 0), 0);
});

test("V2RequestRetention migrates over-cap legacy schema 1 to 2 resumptively with fast-path eviction and O(1) reopen", async () => {
  const root = await tempDir("v2-legacy-compaction-");
  const { store, close } = testPluginRecords(root);
  resources().defer("legacy compaction storage", close);
  const scope = store.scope("opencode-v2-server");
  const payload = "p".repeat(500);
  scope.set("requests/schema", "1");
  scope.set("requests/settled-count", "99");

  // 40 older un-enrolled legacy settled records (created = 100..490).
  const olderSettledKeys = new Set<string>();
  for (let i = 0; i < 40; i++) {
    const sessionID = i % 2 === 0 ? "s-a" : "s-b";
    const id = `legacy-${String(i).padStart(2, "0")}`;
    const created = 100 + i * 10;
    const position: RequestPosition = i % 5 === 0
      ? { after: null, rank: 0, basis: "clock" }
      : { after: i + 1, rank: 1, basis: "stream" };
    seedLegacySettledRecord(scope, {
      sessionID,
      id,
      created,
      position,
      payload,
      enrollSettled: false,
    });
    olderSettledKeys.add(testSettledKey(sessionID, id, created));
  }

  // 10 pre-enrolled newest settled records (created = 600..690), filling maxSettled = 10.
  for (let i = 0; i < 10; i++) {
    const sessionID = i % 2 === 0 ? "s-a" : "s-b";
    const id = `enrolled-${String(i).padStart(2, "0")}`;
    const created = 600 + i * 10;
    const position: RequestPosition = i === 9
      ? { after: null, rank: 0, basis: "clock" }
      : { after: 100 + i, rank: 1, basis: "stream" };
    seedLegacySettledRecord(scope, {
      sessionID,
      id,
      created,
      position,
      payload,
      enrollSettled: true,
    });
  }

  // 1 legacy settled record with "request:"-prefixed id (newest at created = 700).
  seedLegacySettledRecord(scope, {
    sessionID: "s-a",
    id: "request:prefixed",
    outcomeID: "request:prefixed",
    created: 700,
    position: { after: 120, rank: 1, basis: "stream" },
    payload,
    enrollSettled: false,
  });

  // 2 dangling requests/settled/ entries (missing identity + mismatched created).
  scope.set(testSettledKey("s-a", "missing-id", 550), "");
  scope.set(testSettledKey("s-a", "enrolled-00", 555), "");

  // 3 pending requests (no outcome), 2 legacy submission:* records, 1 modern submission record.
  for (let i = 0; i < 3; i++) {
    scope.set(
      testIdentityKey("s-a", `pending-${i}`),
      JSON.stringify({
        version: 1,
        sessionID: "s-a",
        id: `pending-${i}`,
        request: { title: `Pending ${i}` },
      }),
    );
  }
  for (let i = 0; i < 2; i++) {
    scope.set(
      testIdentityKey("s-a", `submission:legacy-msg-${i}`),
      JSON.stringify({
        version: 1,
        sessionID: "s-a",
        id: `submission:legacy-msg-${i}`,
        request: { origin: "palette" },
      }),
    );
  }
  scope.set("requests/submission/s-a/modern-msg", "composer");

  // 4 orphaned full-JSON index rows across timeline/sequence/unanchored.
  const orphanPayload = JSON.stringify({
    id: "request:orphan",
    sessionID: "s-a",
    role: "context",
    time: { created: 123 },
    parts: [{ kind: "text", id: "op", synthetic: false, text: payload }],
  });
  scope.set(
    testIndexKey("timeline", "s-a", testClockKey(123, "request:orphan-1")),
    orphanPayload,
  );
  scope.set(
    testIndexKey("timeline", "s-b", testClockKey(124, "request:orphan-2")),
    orphanPayload,
  );
  scope.set(
    testIndexKey("sequence", "s-a", testSequenceKey(999, 1)),
    orphanPayload,
  );
  scope.set(
    testIndexKey("unanchored", "s-b", testClockKey(125, "request:orphan-4")),
    orphanPayload,
  );

  // Track get("requests/settled/...") calls during Phase "identity".
  const baseStorage = legacyRecordStorage(scope);
  const identityPhaseSettledGets: string[] = [];
  const instrumentedStorage = {
    ...baseStorage,
    get(input: { key: string }, call: { signal: AbortSignal }) {
      const mig = parseMigrationState(scope.get("requests/migration"));
      if (
        mig?.phase === "identity" &&
        input.key.startsWith("requests/settled/")
      ) {
        identityPhaseSettledGets.push(input.key);
      }
      return baseStorage.get(input, call);
    },
  };

  // First instance: non-blocking startup, step through Phase "settled" + 2 chunks of Phase "identity", then close mid-migration.
  const first = new V2RequestRetention(() => instrumentedStorage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 10_000,
  });
  resources().defer("first retention", () => first.close());
  await first.initialize();
  assertEquals(scope.get("requests/schema"), "1");

  while (
    parseMigrationState(scope.get("requests/migration"))?.phase !== "identity"
  ) {
    assertEquals(await first.migrateStep(), true);
  }
  assertEquals(await first.migrateStep(), true);
  assertEquals(await first.migrateStep(), true);
  const midState = parseMigrationState(scope.get("requests/migration"));
  assertEquals(midState?.phase, "identity");
  assertEquals(typeof midState?.cursor, "string");
  assertEquals(scope.get("requests/schema"), "1");
  await first.close();

  // Second instance: resume from persisted cursor and finish via background loop.
  const second = new V2RequestRetention(() => instrumentedStorage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
  });
  resources().defer("second retention", () => second.close());
  await second.initialize();
  await second.migrationDone();

  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get("requests/migration"), undefined);

  // Exact 10 newest settled records remain (enrolled-01..09 at 610..690 + request:prefixed at 700).
  const settledRows = scope.scan({ prefix: "requests/settled/", limit: 100 });
  assertEquals(settledRows.length, 10);
  assertEquals(scope.get("requests/settled-count"), "10");

  // Fast-path proof: 0 get("requests/settled/...") calls for older legacy records during Phase "identity".
  const olderGets = identityPhaseSettledGets.filter((key) =>
    olderSettledKeys.has(key)
  );
  assertEquals(olderGets, []);

  // Older legacy identities and oldest pre-enrolled record (enrolled-00 at 600) were evicted.
  assertEquals(await second.get("s-a", "legacy-00"), undefined);
  assertEquals(await second.get("s-b", "legacy-39"), undefined);
  assertEquals(await second.get("s-a", "enrolled-00"), undefined);
  assertEquals(
    (await second.get("s-a", "request:prefixed"))?.id,
    "request:prefixed",
  );

  // All surviving timeline, sequence, and unanchored index rows are thin pointers without large payloads.
  const survivingTimeline = scope.scan({
    prefix: "requests/timeline/",
    limit: 100,
  });
  const survivingSequence = scope.scan({
    prefix: "requests/sequence/",
    limit: 100,
  });
  const survivingUnanchored = scope.scan({
    prefix: "requests/unanchored/",
    limit: 100,
  });
  assertEquals(survivingTimeline.length, 10);
  assertEquals(survivingSequence.length, 9);
  assertEquals(survivingUnanchored.length, 1);
  for (
    const row of [
      ...survivingTimeline,
      ...survivingSequence,
      ...survivingUnanchored,
    ]
  ) {
    assertEquals(isThinIndexPointer(row.value), true);
    assertEquals(row.value.includes(payload), false);
  }
  const pageA = await second.page("s-a", undefined, 20);
  const pageB = await second.page("s-b", undefined, 20);
  const seqA = await second.page("s-a", undefined, 20, "sequence");
  const unanchoredB = await second.page("s-b", undefined, 20, "unanchored");
  assertEquals(pageA.length + pageB.length, 10);
  assertEquals(pageA[0].id, "request:prefixed");
  assertEquals(seqA[0].id, "request:prefixed");
  assertEquals(unanchoredB.map((m) => m.id), ["request:enrolled-09"]);

  // Pending requests, legacy submission:* records, and modern submission record preserved untouched.
  for (let i = 0; i < 3; i++) {
    assertEquals(
      (await second.get("s-a", `pending-${i}`))?.request?.title,
      `Pending ${i}`,
    );
  }
  assertEquals(await second.submittedOrigin("s-a", "legacy-msg-0"), "palette");
  assertEquals(await second.submittedOrigin("s-a", "legacy-msg-1"), "palette");
  assertEquals(await second.submittedOrigin("s-a", "modern-msg"), "composer");
  await second.close();

  // Third instance: schema "2" reopen performs O(1) no-op with 0 scan() calls.
  let scanCount = 0;
  const thirdStorage = {
    ...baseStorage,
    scan(
      input: { prefix?: string; cursor?: string; limit?: number },
      call: { signal: AbortSignal },
    ) {
      scanCount++;
      return baseStorage.scan(input, call);
    },
  };
  const third = new V2RequestRetention(() => thirdStorage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
  });
  resources().defer("third retention", () => third.close());
  await third.initialize();
  await third.migrationDone();
  assertEquals(scanCount, 0);
  await third.close();
});

test("V2RequestRetention handles concurrent live mutations mid-migration and guards Phase settled put() against inflated counts", async () => {
  const root = await tempDir("v2-legacy-concurrent-");
  const { store, close } = testPluginRecords(root);
  resources().defer("concurrent migration storage", close);
  const scope = store.scope("opencode-v2-server");
  scope.set("requests/schema", "1");
  scope.set("requests/settled-count", "99");

  // 3 pre-enrolled settled records (created = 200, 300, 400).
  const preEnrolled = [
    { sessionID: "s-live", id: "pre-1", created: 200, after: 1 },
    { sessionID: "s-retire", id: "pre-retire", created: 300, after: 10 },
    { sessionID: "s-remove", id: "pre-remove", created: 400, after: 20 },
  ];
  for (const item of preEnrolled) {
    seedLegacySettledRecord(scope, {
      sessionID: item.sessionID,
      id: item.id,
      created: item.created,
      position: { after: item.after, rank: 1, basis: "stream" },
      enrollSettled: true,
    });
  }

  // 25 un-enrolled legacy settled records across s-live, s-retire, s-remove.
  const sessions = ["s-live", "s-retire", "s-remove"] as const;
  for (let i = 0; i < 25; i++) {
    const sessionID = sessions[i % 3];
    seedLegacySettledRecord(scope, {
      sessionID,
      id: `leg-${String(i).padStart(2, "0")}`,
      created: 500 + i * 10,
      position: { after: 30 + i, rank: 1, basis: "stream" },
      enrollSettled: false,
    });
  }

  const storage = legacyRecordStorage(scope);
  const retention = new V2RequestRetention(() => storage, 10, {
    migrationChunkSize: 1,
    migrationYieldMs: 10_000,
  });
  resources().defer("concurrent retention", () => retention.close());
  await retention.initialize();

  // Step 1 chunk into Phase "settled": cursor lands on pre-1 (created = 200).
  assertEquals(await retention.migrateStep(), true);
  assertEquals(
    parseMigrationState(scope.get("requests/migration"))?.phase,
    "settled",
  );

  // Mid-Phase "settled": live put <= cursor, live put > cursor, and update an un-enrolled legacy record.
  await retention.put({
    sessionID: "s-live",
    id: "live-before-cursor",
    outcome: {
      id: "request:live-before-cursor",
      sessionID: "s-live",
      role: "context",
      time: { created: 150 },
      parts: [],
    },
    position: { after: 2, rank: 1, basis: "stream" },
  });
  await retention.put({
    sessionID: "s-live",
    id: "live-after-cursor",
    outcome: {
      id: "request:live-after-cursor",
      sessionID: "s-live",
      role: "context",
      time: { created: 350 },
      parts: [],
    },
    position: { after: 3, rank: 1, basis: "stream" },
  });
  await retention.put({
    sessionID: "s-live",
    id: "leg-00",
    request: { title: "Updated live during settled" },
    outcome: {
      id: "request:leg-00",
      sessionID: "s-live",
      role: "context",
      time: { created: 500 },
      parts: [],
    },
    position: { after: 30, rank: 1, basis: "stream" },
  });

  // Inflated "99" count MUST NOT have triggered inline pruning during Phase "settled".
  assertEquals((await retention.get("s-live", "pre-1"))?.id, "pre-1");
  assertEquals(
    (await retention.get("s-retire", "pre-retire"))?.id,
    "pre-retire",
  );
  assertEquals(
    (await retention.get("s-remove", "pre-remove"))?.id,
    "pre-remove",
  );
  assertEquals(
    (await retention.get("s-live", "live-before-cursor"))?.id,
    "live-before-cursor",
  );
  assertEquals(
    (await retention.get("s-live", "live-after-cursor"))?.id,
    "live-after-cursor",
  );

  // Live observe() adding a pending request mid-Phase "settled".
  await retention.observe({
    sessionID: "s-live",
    id: "live-pending",
    request: { title: "Pending live" },
  });

  // Advance to Phase "identity" + 2 chunks, then run live retire() and remove().
  while (
    parseMigrationState(scope.get("requests/migration"))?.phase !== "identity"
  ) {
    assertEquals(await retention.migrateStep(), true);
  }
  assertEquals(await retention.migrateStep(), true);
  assertEquals(await retention.migrateStep(), true);

  const retiredCount = await retention.retire("s-retire", 10);
  assertEquals(retiredCount > 0, true);
  await retention.remove("s-remove");

  // Advance to Phase "timeline" and insert a newest live settled record.
  while (
    parseMigrationState(scope.get("requests/migration"))?.phase !== "timeline"
  ) {
    assertEquals(await retention.migrateStep(), true);
  }
  await retention.put({
    sessionID: "s-live",
    id: "live-newest",
    outcome: {
      id: "request:live-newest",
      sessionID: "s-live",
      role: "context",
      time: { created: 9999 },
      parts: [],
    },
    position: { after: 999, rank: 1, basis: "stream" },
  });

  // Finish migration to schema "2".
  while (await retention.migrateStep()) {
    // stepping to completion
  }
  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get("requests/migration"), undefined);

  const settledRows = scope.scan({ prefix: "requests/settled/", limit: 100 });
  const reportedCount = Number(scope.get("requests/settled-count") ?? 0);
  assertEquals(settledRows.length, reportedCount);
  assertEquals(settledRows.length <= 10, true);

  // Verify zero dangling settled rows and zero orphan index rows.
  for (const row of settledRows) {
    const parsed = parseSettledKey(row.key)!;
    const identity = await retention.get(parsed.sessionID, parsed.id);
    assertEquals(identity !== undefined, true);
  }
  for (const kind of ["timeline", "sequence", "unanchored"] as const) {
    const rows = scope.scan({ prefix: `requests/${kind}/`, limit: 100 });
    for (const row of rows) {
      assertEquals(isThinIndexPointer(row.value), true);
      const parsedKey = parseIndexKey(row.key, kind)!;
      const [refId] = candidateIndexRecordIds(row.value);
      assertEquals(
        (await retention.get(parsedKey.sessionID, refId)) !== undefined,
        true,
      );
    }
  }

  // Live newest settled record & pending request survived; s-remove and retired s-retire are gone.
  assertEquals(
    (await retention.get("s-live", "live-newest"))?.id,
    "live-newest",
  );
  assertEquals(
    (await retention.get("s-live", "live-pending"))?.request?.title,
    "Pending live",
  );
  assertEquals(await retention.page("s-remove", undefined, 20), []);
  assertEquals(await retention.page("s-retire", undefined, 20, "sequence"), []);
});

test("V2RequestRetention retire() ignores stale sequence keys, deduplicates batch hits, and handles un-enrolled legacy records accurately", async () => {
  const root = await tempDir("v2-retire-stale-dedup-");
  const { store, close } = testPluginRecords(root);
  resources().defer("retire stale storage", close);
  const scope = store.scope("opencode-v2-server");
  const sid = "s-retire-check";
  scope.set("requests/schema", "2");
  scope.set("requests/settled-count", "2");

  // r-keep at after=2 (enrolled) + stale sequence key at after=10 pointing to r-keep.
  seedLegacySettledRecord(scope, {
    sessionID: sid,
    id: "r-keep",
    created: 100,
    position: { after: 2, rank: 1, basis: "stream" },
    enrollSettled: true,
  });
  const staleKeepSeqKey = testIndexKey("sequence", sid, testSequenceKey(10, 1));
  scope.set(staleKeepSeqKey, encodeIndexPointer("r-keep", 10.5));

  // r-drop at after=8 (enrolled) + duplicate stale sequence key at after=9 pointing to r-drop.
  seedLegacySettledRecord(scope, {
    sessionID: sid,
    id: "r-drop",
    created: 200,
    position: { after: 8, rank: 1, basis: "stream" },
    enrollSettled: true,
  });
  const dupDropSeqKey = testIndexKey("sequence", sid, testSequenceKey(9, 1));
  scope.set(dupDropSeqKey, encodeIndexPointer("r-drop", 9.5));

  // r-legacy at after=11 (NOT enrolled in requests/settled/).
  seedLegacySettledRecord(scope, {
    sessionID: sid,
    id: "r-legacy",
    created: 300,
    position: { after: 11, rank: 1, basis: "stream" },
    enrollSettled: false,
  });

  const storage = legacyRecordStorage(scope);
  const retention = new V2RequestRetention(() => storage, 2);
  resources().defer("retire retention", () => retention.close());
  await retention.initialize();

  const retiredCount = await retention.retire(sid, 5);
  assertEquals(retiredCount, 2);

  // r-keep is completely intact; its stale after=10 key was deleted.
  assertEquals((await retention.get(sid, "r-keep"))?.id, "r-keep");
  assertEquals(scope.get(staleKeepSeqKey), undefined);
  assertEquals(
    scope.get(testSettledKey(sid, "r-keep", 100)) !== undefined,
    true,
  );
  assertEquals(
    (await retention.page(sid, undefined, 10, "sequence")).map((m) => m.id),
    ["request:r-keep"],
  );

  // r-drop & r-legacy are gone; settled-count decremented by 1 (from 2 to 1), not 2 or 3.
  assertEquals(await retention.get(sid, "r-drop"), undefined);
  assertEquals(await retention.get(sid, "r-legacy"), undefined);
  assertEquals(scope.get(dupDropSeqKey), undefined);
  assertEquals(scope.get("requests/settled-count"), "1");

  // Updating an un-enrolled legacy settled record via put() enrolls it, compacts indexes, and prunes oldest when over cap (maxSettled = 2).
  await retention.put({
    sessionID: sid,
    id: "r-second",
    outcome: {
      id: "request:r-second",
      sessionID: sid,
      role: "context",
      time: { created: 250 },
      parts: [],
    },
    position: { after: 3, rank: 1, basis: "stream" },
  });
  assertEquals(scope.get("requests/settled-count"), "2");

  const largePayload = "z".repeat(300);
  seedLegacySettledRecord(scope, {
    sessionID: sid,
    id: "r-unenrolled-touch",
    created: 400,
    position: { after: 4, rank: 1, basis: "stream" },
    payload: largePayload,
    enrollSettled: false,
  });
  const touched = (await retention.get(sid, "r-unenrolled-touch"))!;
  await retention.put({
    ...touched,
    request: { title: "Touched" },
  });
  assertEquals(scope.get("requests/settled-count"), "2");
  assertEquals(
    scope.get(testSettledKey(sid, "r-unenrolled-touch", 400)) !== undefined,
    true,
  );
  // Oldest enrolled record (r-keep at created=100) was pruned to maintain maxSettled = 2.
  assertEquals(await retention.get(sid, "r-keep"), undefined);
  const timelineRows = scope.scan({
    prefix: `requests/timeline/${sid}/`,
    limit: 10,
  });
  assertEquals(timelineRows.length, 2);
  for (const row of timelineRows) {
    assertEquals(isThinIndexPointer(row.value), true);
    assertEquals(row.value.includes(largePayload), false);
  }
});

test("V2RequestRetention tolerates malformed #keys() outcomes during migration and isolates cross-session corrupt rows in remove()", async () => {
  const root = await tempDir("v2-malformed-and-remove-guard-");
  const { store, close } = testPluginRecords(root);
  resources().defer("malformed storage", close);
  const scope = store.scope("opencode-v2-server");
  scope.set("requests/schema", "1");

  // Corrupt identity rows with non-finite created (serialized null) and empty outcome.id + orphan timeline rows.
  scope.set(
    testIdentityKey("s-corrupt", "bad-ts"),
    JSON.stringify({
      version: 1,
      sessionID: "s-corrupt",
      id: "bad-ts",
      outcome: {
        id: "request:bad-ts",
        sessionID: "s-corrupt",
        role: "context",
        time: { created: Number.NaN },
        parts: [],
      },
      position: { after: 1, rank: 1, basis: "stream" },
    }),
  );
  scope.set(
    testIdentityKey("s-corrupt", "bad-id"),
    JSON.stringify({
      version: 1,
      sessionID: "s-corrupt",
      id: "bad-id",
      outcome: {
        id: "",
        sessionID: "s-corrupt",
        role: "context",
        time: { created: 10 },
        parts: [],
      },
    }),
  );
  const orphanBadTs = testIndexKey(
    "timeline",
    "s-corrupt",
    testClockKey(10, "request:bad-ts"),
  );
  const orphanBadId = testIndexKey(
    "timeline",
    "s-corrupt",
    testClockKey(10, "request:bad-id"),
  );
  scope.set(orphanBadTs, encodeIndexPointer("bad-ts"));
  scope.set(orphanBadId, encodeIndexPointer("bad-id"));

  // Cross-session isolation: sessionB has valid enrolled rB; sessionA has a corrupt row claiming sessionB/rB.
  seedLegacySettledRecord(scope, {
    sessionID: "sessionB",
    id: "rB",
    created: 500,
    position: { after: 5, rank: 1, basis: "stream" },
    enrollSettled: true,
  });
  const corruptAKey = testIdentityKey("sessionA", "corrupt");
  scope.set(
    corruptAKey,
    JSON.stringify({
      version: 1,
      sessionID: "sessionB",
      id: "rB",
      outcome: {
        id: "request:rB",
        sessionID: "sessionB",
        role: "context",
        time: { created: 500 },
        parts: [],
      },
    }),
  );

  const storage = legacyRecordStorage(scope);
  const retention = new V2RequestRetention(() => storage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
  });
  resources().defer("malformed retention", () => retention.close());
  await retention.initialize();
  await retention.migrationDone();

  // Migration finished cleanly without throwing and removed the corrupt/orphan index rows.
  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get(orphanBadTs), undefined);
  assertEquals(scope.get(orphanBadId), undefined);
  // bad-ts (non-finite created) is not enrolled; bad-id (finite created: 10) and rB are enrolled (2 total).
  assertEquals(scope.get("requests/settled-count"), "2");

  // Direct put with NaN outcome timestamp and non-finite position does not throw or create indexes.
  await retention.put({
    sessionID: "s-corrupt",
    id: "nan-direct",
    outcome: {
      id: "request:nan-direct",
      sessionID: "s-corrupt",
      role: "context",
      time: { created: Number.NaN },
      parts: [],
    },
    position: { after: Number.NaN, rank: Number.NaN, basis: "stream" },
  });
  assertEquals(scope.get("requests/settled-count"), "2");

  // Removing sessionA deletes sessionA's corrupt row while leaving sessionB 100% untouched.
  await retention.remove("sessionA");
  assertEquals(scope.get(corruptAKey), undefined);
  assertEquals((await retention.get("sessionB", "rB"))?.id, "rB");
  assertEquals(
    scope.get(testSettledKey("sessionB", "rB", 500)) !== undefined,
    true,
  );
  assertEquals(scope.get("requests/settled-count"), "2");
});

test("V2RequestRetention retries transient background migration errors with backoff and stops cleanly at maxRetries", async () => {
  const root = await tempDir("v2-migration-backoff-");
  const { store, close } = testPluginRecords(root);
  resources().defer("backoff storage", close);

  // Case 1: 2 transient scan errors then success -> recovers to schema "2".
  const scope1 = store.scope("transient-recover");
  scope1.set("requests/schema", "1");
  seedLegacySettledRecord(scope1, {
    sessionID: "s-ok",
    id: "r1",
    created: 100,
    position: { after: 1, rank: 1, basis: "stream" },
    enrollSettled: false,
  });
  const base1 = legacyRecordStorage(scope1);
  let remainingFailures = 2;
  const errors1: unknown[] = [];
  const flakyStorage = {
    ...base1,
    scan(
      input: { prefix?: string; cursor?: string; limit?: number },
      call: { signal: AbortSignal },
    ) {
      if (remainingFailures > 0) {
        remainingFailures--;
        return Promise.reject(new Error("transient scan failure"));
      }
      return base1.scan(input, call);
    },
  };
  const recovering = new V2RequestRetention(() => flakyStorage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
    migrationRetryBaseMs: 1,
    migrationRetryMaxMs: 4,
    migrationMaxRetries: 3,
    onMigrationError: (error) => errors1.push(error),
  });
  resources().defer("recovering retention", () => recovering.close());
  await recovering.initialize();
  await recovering.migrationDone();
  assertEquals(errors1.length, 2);
  assertEquals(scope1.get("requests/schema"), "2");

  // Case 2: permanent scan error -> stops cleanly after migrationMaxRetries + 1 attempts.
  const scope2 = store.scope("permanent-fail");
  scope2.set("requests/schema", "1");
  const base2 = legacyRecordStorage(scope2);
  const errors2: unknown[] = [];
  const brokenStorage = {
    ...base2,
    scan() {
      return Promise.reject(new Error("permanent scan failure"));
    },
  };
  const failing = new V2RequestRetention(() => brokenStorage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
    migrationRetryBaseMs: 1,
    migrationRetryMaxMs: 4,
    migrationMaxRetries: 3,
    onMigrationError: (error) => errors2.push(error),
  });
  resources().defer("failing retention", () => failing.close());
  await failing.initialize();
  await failing.migrationDone();
  assertEquals(errors2.length, 4);
  assertEquals(scope2.get("requests/schema"), "1");
});

test("V2RequestRetention propagates transient storage.get errors in #migrateIndexChunk without deleting valid index rows or advancing the cursor", async () => {
  const root = await tempDir("v2-migrate-index-get-error-");
  const { store, close } = testPluginRecords(root);
  resources().defer("index get error storage", close);
  const scope = store.scope("opencode-v2-server");
  scope.set("requests/schema", "1");
  const payload = "q".repeat(300);
  seedLegacySettledRecord(scope, {
    sessionID: "s-idx",
    id: "r-keep",
    created: 100,
    position: { after: 4, rank: 1, basis: "stream" },
    payload,
    enrollSettled: true,
  });
  const targetIdentityKey = testIdentityKey("s-idx", "r-keep");
  const timelineKey = testIndexKey(
    "timeline",
    "s-idx",
    testClockKey(100, "request:r-keep"),
  );
  const base = legacyRecordStorage(scope);
  let failTimelineRead = false;
  const storage = {
    ...base,
    get(input: { key: string }, call: { signal: AbortSignal }) {
      if (failTimelineRead && input.key === targetIdentityKey) {
        failTimelineRead = false;
        return Promise.reject(
          Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR",
          }),
        );
      }
      return base.get(input, call);
    },
  };
  const retention = new V2RequestRetention(() => storage, 10, {
    migrationChunkSize: 5,
    migrationYieldMs: 10_000,
  });
  resources().defer("index get error retention", () => retention.close());
  await retention.initialize();

  // Step through Phase "settled" and Phase "identity" until Phase "timeline".
  while (
    parseMigrationState(scope.get("requests/migration"))?.phase !== "timeline"
  ) {
    assertEquals(await retention.migrateStep(), true);
  }
  const beforeErrorState = parseMigrationState(scope.get("requests/migration"));
  assertEquals(beforeErrorState, { phase: "timeline" });

  // Inject a transient storage.get error during Phase "timeline".
  failTimelineRead = true;
  await assertRejects(
    () => retention.migrateStep(),
    Error,
    "database is locked",
  );

  // The valid index row must NOT be deleted and the cursor must NOT advance.
  assertEquals(scope.get(timelineKey) !== undefined, true);
  assertEquals(
    parseMigrationState(scope.get("requests/migration")),
    { phase: "timeline" },
  );
  assertEquals(scope.get("requests/schema"), "1");

  // Retrying completes migration cleanly and compacts the surviving index rows.
  while (await retention.migrateStep()) {
    // stepping to completion
  }
  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get("requests/migration"), undefined);
  const compactedTimeline = scope.get(timelineKey);
  assertEquals(compactedTimeline !== undefined, true);
  assertEquals(isThinIndexPointer(compactedTimeline!), true);
  assertEquals(compactedTimeline!.includes(payload), false);
  assertEquals(
    (await retention.page("s-idx", undefined, 10)).map((m) => m.id),
    ["request:r-keep"],
  );
  assertEquals(
    (await retention.page("s-idx", undefined, 10, "sequence")).map((m) => m.id),
    ["request:r-keep"],
  );
});

test("V2RequestRetention auto-resumes background migration on successful put() after backoff exhaustion", async () => {
  const root = await tempDir("v2-migration-auto-resume-");
  const { store, close } = testPluginRecords(root);
  resources().defer("auto resume storage", close);
  const scope = store.scope("opencode-v2-server");
  scope.set("requests/schema", "1");
  scope.set("requests/settled-count", "99");

  for (let i = 0; i < 10; i++) {
    seedLegacySettledRecord(scope, {
      sessionID: "s-resume",
      id: `leg-${String(i).padStart(2, "0")}`,
      created: 100 + i * 10,
      position: { after: i + 1, rank: 1, basis: "stream" },
      payload: "r".repeat(200),
      enrollSettled: false,
    });
  }
  seedLegacySettledRecord(scope, {
    sessionID: "s-resume",
    id: "pre-1",
    created: 200,
    position: { after: 20, rank: 1, basis: "stream" },
    enrollSettled: true,
  });
  seedLegacySettledRecord(scope, {
    sessionID: "s-resume",
    id: "pre-2",
    created: 210,
    position: { after: 21, rank: 1, basis: "stream" },
    enrollSettled: true,
  });

  const base = legacyRecordStorage(scope);
  let failScans = true;
  const errors: unknown[] = [];
  const storage = {
    ...base,
    scan(
      input: { prefix?: string; cursor?: string; limit?: number },
      call: { signal: AbortSignal },
    ) {
      if (failScans) {
        return Promise.reject(new Error("storage temporarily unavailable"));
      }
      return base.scan(input, call);
    },
  };
  const retention = new V2RequestRetention(() => storage, 5, {
    migrationChunkSize: 5,
    migrationYieldMs: 0,
    migrationRetryBaseMs: 1,
    migrationRetryMaxMs: 4,
    migrationMaxRetries: 2,
    onMigrationError: (error) => errors.push(error),
  });
  resources().defer("auto resume retention", () => retention.close());
  await retention.initialize();
  await retention.migrationDone();

  // Exhausted retries during Phase "settled": still schema "1".
  assertEquals(errors.length, 3);
  assertEquals(scope.get("requests/schema"), "1");

  // Storage recovers; a successful live put() must automatically restart migration.
  failScans = false;
  await retention.put({
    sessionID: "s-resume",
    id: "live-after-recovery",
    outcome: {
      id: "request:live-after-recovery",
      sessionID: "s-resume",
      role: "context",
      time: { created: 300 },
      parts: [],
    },
    position: { after: 30, rank: 1, basis: "stream" },
  });
  await retention.migrationDone();

  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get("requests/migration"), undefined);
  assertEquals(scope.get("requests/settled-count"), "5");
  assertEquals(
    scope.scan({ prefix: "requests/settled/", limit: 20 }).length,
    5,
  );
  assertEquals(
    (await retention.get("s-resume", "live-after-recovery"))?.id,
    "live-after-recovery",
  );
  for (
    const row of [
      ...scope.scan({ prefix: "requests/timeline/", limit: 20 }),
      ...scope.scan({ prefix: "requests/sequence/", limit: 20 }),
    ]
  ) {
    assertEquals(isThinIndexPointer(row.value), true);
  }
});
