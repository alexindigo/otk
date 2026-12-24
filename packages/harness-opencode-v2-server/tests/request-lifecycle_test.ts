// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Storage, StorageWrite } from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import {
  legacyRecordStorage,
  testPluginRecords,
} from "../../../tests/support/record-storage.ts";
import { resources, tempDir, test } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { waitFor } from "../../../tests/support/wait-for.ts";
import {
  ageKey,
  agePrefix,
  LIFECYCLE_BATCH,
  maintenanceDelay,
  maintenanceLoop,
  MAX_RETAINED_REQUESTS,
  parseAgeKey,
  parseBackfill,
  parseRecordTail,
  pointerDelta,
  recordAge,
  recountAfter,
  runRequestMaintenance,
} from "../request-lifecycle.ts";
import { legacyTranscriptFixture } from "./legacy-transcript-fixture.ts";
import {
  encodeIndexPointer,
  indexOwner,
  type RequestEdge,
  type RetainedRequest,
  salvageRequest,
  unreadableIndexKeys,
  V2RequestRetention,
} from "../request-retention.ts";

const never = new AbortController().signal;

async function records(name: string) {
  const { store, close } = testPluginRecords(await tempDir(name));
  resources().defer(name, close);
  const scope = store.scope("opencode-v2-server");
  const all = (prefix: string) => {
    const keys: string[] = [];
    for (;;) {
      const page = scope.scan({ prefix, after: keys.at(-1), limit: 1000 });
      keys.push(...page.map(({ key }) => key));
      if (page.length < 1000) return keys;
    }
  };
  return { scope, all, storage: legacyRecordStorage(scope) };
}

function settled(
  sessionID: string,
  id: string,
  created: number,
): RetainedRequest & {
  position: { after: number; rank: number; basis: "stream" };
} {
  return {
    sessionID,
    id,
    outcome: {
      id: `request:${id}`,
      sessionID,
      role: "context",
      time: { created },
      parts: [],
    },
    position: { after: created, rank: 1, basis: "stream" },
  };
}

/** Writes records like the schema 1 owner did, without their age pointers. */
async function seedSchema1(
  scope: Awaited<ReturnType<typeof records>>["scope"],
  values: Iterable<RetainedRequest>,
) {
  const staged = new Map<string, string>();
  const storage: Storage = {
    get: ({ key }) => Promise.resolve({ value: staged.get(key) }),
    put: () => Promise.reject(new Error("unused")),
    delete: () => Promise.reject(new Error("unused")),
    scan: () => Promise.resolve({ items: [] }),
    batch: ({ writes }) => {
      for (const write of writes) {
        if (write.kind === "put") staged.set(write.key, String(write.value));
      }
      return Promise.resolve({});
    },
  };
  const writer = new V2RequestRetention(() => storage, {
    cap: Number.MAX_SAFE_INTEGER,
    now: () => 0,
  });
  for (const value of values) {
    await writer.put(value);
    const identity = `requests/identity/${
      encodeURIComponent(value.sessionID)
    }/${encodeURIComponent(value.id)}`;
    const { observed: _, ...legacy } = JSON.parse(staged.get(identity)!);
    staged.set(identity, JSON.stringify(legacy));
  }
  scope.transaction(() => {
    for (const [key, value] of staged) {
      if (!key.startsWith(agePrefix) && key !== "requests/settled-count") {
        scope.set(key, value);
      }
    }
    scope.set("requests/schema", "1");
  });
  return staged.size;
}

/** Every storage call one lifecycle step makes, for its batch bounds. */
function measured(storage: Storage) {
  const step = { reads: 0, limits: [] as number[], writes: [] as number[] };
  const port: Storage = {
    ...storage,
    get(input, call) {
      step.reads++;
      return storage.get(input, call);
    },
    scan(input, call) {
      step.limits.push(input.limit!);
      return storage.scan(input, call);
    },
    batch(input, call) {
      step.writes.push(input.writes.length);
      return storage.batch(input, call);
    },
  };
  return {
    port,
    take() {
      const { reads, limits, writes } = step;
      Object.assign(step, { reads: 0, limits: [], writes: [] });
      return { reads, limits, writes };
    },
  };
}

test("V2 schema 1 backlog migrates in resumable bounded steps and keeps exactly the newest records", async () => {
  const { scope, all, storage } = await records("v2-lifecycle-backlog-");
  const cap = 500, sessions = 40, each = 500, unsettled = 300;
  const values: RetainedRequest[] = [];
  for (let n = 0; n < sessions * each; n++) {
    values.push(settled(`s/${n % sessions}`, `failure:${n}`, 1000 + n));
  }
  for (let n = 0; n < unsettled; n++) {
    values.push({
      sessionID: `s/${n % sessions}`,
      id: `submission:${n}`,
      request: { origin: "composer" },
    });
  }
  await seedSchema1(scope, values);
  // Only the newest records passed through the owner that wrote pointers.
  scope.transaction(() => {
    for (let n = sessions * each - 200; n < sessions * each; n++) {
      const [sessionID, id] = [`s/${n % sessions}`, `failure:${n}`];
      scope.set(ageKey({ created: 1000 + n, sessionID, id }), "");
    }
    scope.set("requests/settled-count", "200");
  });
  assertEquals(all("requests/identity/").length, 20_300);

  let port = measured(storage);
  let owner = new V2RequestRetention(() => port.port, { cap });
  await owner.initialize();
  const start = port.take();
  assert(start.reads + start.limits.length <= 4, "Startup does no migration");
  assertEquals(all("requests/identity/").length, 20_300);

  let steps = 0, live = 0;
  for (; await owner.maintain(); steps++) {
    const { reads, limits, writes } = port.take();
    assert(limits.length <= 2, `scans per step: ${limits}`);
    assert(limits.every((limit) => limit <= LIFECYCLE_BATCH));
    assert(reads <= 3 * LIFECYCLE_BATCH, `reads per step: ${reads}`);
    assert(writes.length <= 1, `batches per step: ${writes}`);
    // Identity, timeline, sequence and pointer per record, plus the count.
    assert(writes.every((size) => size <= 4 * LIFECYCLE_BATCH + 2));
    const pointers = all(agePrefix).length;
    assert(pointers <= cap + 2 * LIFECYCLE_BATCH, "The cap holds throughout");
    if (steps % 40 === 7) {
      // Live traffic continues during the migration.
      await owner.put(settled("live", `per_${live}`, 900_000 + live++));
      const { writes: put } = port.take();
      assert(put.length <= 2 && put.every((size) => size <= 402));
    }
    if (steps === 60) {
      const saved = JSON.parse(scope.get("requests/backfill")!);
      assertEquals(saved.phase, "pointers");
      await owner.close();
      port = measured(storage);
      const cursors: (string | undefined)[] = [];
      owner = new V2RequestRetention(() => ({
        ...port.port,
        scan(input, call) {
          if (input.prefix === "requests/identity/") cursors.push(input.cursor);
          return port.port.scan(input, call);
        },
      }), { cap });
      await owner.initialize();
      while (!cursors.length) await owner.maintain();
      assertEquals(cursors, [saved.after], "Resumes at the stored cursor");
      port.take();
    }
  }
  assert(steps > 2 * 203, "The backlog took many separate steps");
  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(scope.get("requests/backfill"), undefined);
  assertEquals(scope.get("requests/settled-count"), String(cap));
  const expected = [
    ...Array.from({ length: live }, (_, n) => ["live", `per_${n}`]),
    ...Array.from({ length: cap - live }, (_, n) => {
      const at = sessions * each - 1 - n;
      return [`s/${at % sessions}`, `failure:${at}`];
    }),
  ].map(([sid, id]) => `${encodeURIComponent(sid)}/${encodeURIComponent(id)}`)
    .sort();
  const tails = (prefix: string, at: number) =>
    all(prefix).map((key) => key.split("/").slice(at).join("/")).sort();
  assertEquals(tails("requests/identity/", 2), expected);
  assertEquals(tails(agePrefix, 3), expected);
  assertEquals(all("requests/timeline/").length, cap);
  assertEquals(all("requests/sequence/").length, cap);
  assertEquals(all("requests/unanchored/").length, 0);
  assertEquals(await owner.maintain(), false);
});

test("V2 records without an outcome are pointed at once and share the cap", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-observe-");
  let now = 10;
  const owner = new V2RequestRetention(() => storage, {
    cap: 3,
    now: () => now++,
  });
  await owner.initialize();
  assertEquals(scope.get("requests/schema"), "2", "A new area starts current");
  const observe = (id: string, title = id) =>
    owner.observe({ sessionID: "s", id, request: { title } });
  await observe("a");
  await observe("b");
  await observe("a", "changed facts");
  assertEquals(all(agePrefix), [
    ageKey({ created: 10, sessionID: "s", id: "a" }),
    ageKey({ created: 11, sessionID: "s", id: "b" }),
  ]);
  await owner.put(settled("s", "a", 50));
  assertEquals(all(agePrefix), [
    ageKey({ created: 11, sessionID: "s", id: "b" }),
    ageKey({ created: 50, sessionID: "s", id: "a" }),
  ], "Settling moves the one pointer");
  await observe("c");
  await observe("d");
  assertEquals(await owner.get("s", "b"), undefined);
  assertEquals(all("requests/identity/").length, 3);
  assertEquals(scope.get("requests/settled-count"), "3");
  await owner.retire("s", 50);
  assertEquals(scope.get("requests/settled-count"), "2");
  await owner.remove("s");
  assertEquals(scope.get("requests/settled-count"), "0");
  assertEquals(
    all("requests/").filter((key) => key.split("/").length > 3),
    [],
  );
});

test("V2 pruning passes over waiting requests and takes the next oldest", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-waiting-");
  const waiting = new Set<string>();
  let now = 0;
  const owner = new V2RequestRetention(() => storage, {
    cap: 5,
    now: () => now++,
    waiting: (id) => waiting.has(id),
  });
  await owner.initialize();
  // More waiting requests than one step can read, all older than the rest.
  for (let n = 0; n < LIFECYCLE_BATCH + 20; n++) {
    waiting.add(`per_${n}`);
    await owner.observe({ sessionID: "s", id: `per_${n}`, request: { n } });
  }
  for (let n = 0; n < 10; n++) {
    await owner.put(settled("s", `done_${n}`, 1000 + n));
  }
  while (await owner.maintain());
  assertEquals(all("requests/identity/").length, waiting.size);
  for (const id of waiting) assert(await owner.get("s", id), id);
  assertEquals(await owner.get("s", "done_9"), undefined);
  // Answered requests are ordinary history again.
  waiting.clear();
  waiting.add("per_0");
  while (await owner.maintain());
  assertEquals(scope.get("requests/settled-count"), "5");
  assert(await owner.get("s", "per_0"));
  assert(await owner.get("s", `per_${LIFECYCLE_BATCH + 19}`));
  assertEquals(await owner.get("s", "per_1"), undefined);
});

test("V2 unreadable records are removed with their known rows and do not stop the cap", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-unreadable-");
  await seedSchema1(
    scope,
    Array.from({ length: 8 }, (_, n) => settled("s", `r${n}`, 10 + n)),
  );
  const identity = (id: string) => `requests/identity/s/${id}`;
  const stored = JSON.parse(scope.get(identity("r0"))!);
  scope.set(identity("r0"), JSON.stringify({ ...stored, version: 9 }));
  scope.set(all("requests/timeline/").at(-1)!, "{an unreadable row of r0");
  scope.set(identity("r1"), "{truncated");
  scope.set(
    identity("r2"),
    JSON.stringify({ sessionID: "s", id: "r2", version: 1, outcome: {} }),
  );
  // An older owner could leave a pointer whose record is gone.
  scope.set(ageKey({ created: 1, sessionID: "s", id: "gone" }), "");
  scope.set("requests/settled-count", "1");
  const diagnostics: unknown[] = [];
  const owner = new V2RequestRetention(() => storage, {
    cap: 5,
    diagnostic: (error) => diagnostics.push(error),
  });
  await owner.initialize();
  while (await owner.maintain());
  assertEquals(
    all("requests/identity/"),
    ["r3", "r4", "r5", "r6", "r7"].map(identity),
  );
  assertEquals(all(agePrefix).length, 5);
  assertEquals(scope.get("requests/settled-count"), "5");
  assertEquals(
    (await owner.page("s", undefined, 10)).map(({ id }) => id),
    ["request:r7", "request:r6", "request:r5", "request:r4", "request:r3"],
  );
  assert(diagnostics.length >= 1);
  assert(String(diagnostics[0]).includes("unreadable retained request"));
});

test("V2 pruning an unreadable record keeps the rows of the records its damaged fields name", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-damaged-");
  await seedSchema1(
    scope,
    Array.from({ length: 6 }, (_, n) => settled("s", `r${n}`, 10 + n)),
  );
  const damaged = "requests/identity/s/r0";
  // Unreadable, with the message of one record and the position of another.
  scope.set(
    damaged,
    JSON.stringify({
      ...settled("s", "r3", 13),
      id: "r0",
      position: settled("s", "r4", 14).position,
      version: 9,
    }),
  );
  const owner = new V2RequestRetention(() => storage, { cap: 3 });
  await owner.initialize();
  // The damaged age sorts it after r2, so r1 and r2 go with it.
  while (await owner.maintain());
  assertEquals(
    all("requests/identity/"),
    ["r3", "r4", "r5"].map((id) => `requests/identity/s/${id}`),
  );
  for (const index of ["timeline", "sequence"] as const) {
    assertEquals(
      (await owner.page("s", undefined, 10, index)).map(({ id }) => id),
      ["request:r5", "request:r4", "request:r3"],
      index,
    );
  }
});

for (const index of ["timeline", "sequence", "unanchored"] as const) {
  test(`V2 ${index} pages reach every readable record past the rows an unreadable one left`, async () => {
    const { all, scope, storage } = await records(`v2-lifecycle-${index}-`);
    const count = 12, broken = [11, 10, 9, 8, 5];
    await seedSchema1(
      scope,
      Array.from({ length: count }, (_, n) => ({
        ...settled("s", `r${n}`, 10 + n),
        ...(index === "unanchored" && {
          position: { after: null, rank: 0, basis: "clock" as const },
        }),
      })),
    );
    for (const n of broken) scope.set(`requests/identity/s/r${n}`, "{cut");
    const owner = new V2RequestRetention(() => storage, {
      cap: count - broken.length,
    });
    await owner.initialize();
    while (await owner.maintain());
    assertEquals(
      all("requests/identity/").length,
      count - broken.length,
      "Only the unreadable records went",
    );
    const limit = 2, seen: string[] = [];
    let before: RequestEdge | undefined;
    for (;;) {
      const page = await owner.page("s", before, limit, index);
      seen.push(...page.map(({ id }) => id));
      if (page.length < limit) break;
      const last = page.at(-1)!;
      before = {
        created: last.time.created,
        id: last.id,
        order: last.sourceOrder,
      };
    }
    assertEquals(
      seen,
      [7, 6, 4, 3, 2, 1, 0].map((n) => `request:r${n}`),
      "A short page means the end",
    );
  });
}

test("V2 requests that settle after pruning passed over them bring the count back to the cap", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-settle-");
  const waiting = new Set<string>();
  let now = 0, due = false;
  const owner = new V2RequestRetention(() => storage, {
    cap: 5,
    now: () => now++,
    waiting: (id) => waiting.has(id),
    overdue: () => due = true,
  });
  await owner.initialize();
  const count = 2 * LIFECYCLE_BATCH + 20;
  for (let n = 0; n < count; n++) {
    waiting.add(`per_${n}`);
    await owner.observe({ sessionID: "s", id: `per_${n}`, request: { n } });
  }
  while (await owner.maintain());
  assertEquals(all(agePrefix).length, count);
  due = false;
  for (let n = 0; n < count; n++) {
    waiting.delete(`per_${n}`);
    await owner.put(settled("s", `per_${n}`, 1000 + n));
  }
  if (due) { while (await owner.maintain()); }
  assertEquals(all(agePrefix).length, 5);
  assertEquals(scope.get("requests/settled-count"), "5");
  assert(await owner.get("s", `per_${count - 1}`), "The newest ones stay");
});

test("V2 pruning that stopped at waiting requests continues without another insertion", async () => {
  const { scope, storage } = await records("v2-lifecycle-continue-");
  const blocked = LIFECYCLE_BATCH + 50;
  const values: RetainedRequest[] = [];
  for (let n = 0; n < blocked; n++) {
    values.push({ sessionID: "s", id: `per_${n}`, request: { n } });
  }
  for (let n = blocked; n < MAX_RETAINED_REQUESTS; n++) {
    values.push(settled("s", `done_${n}`, 1000 + n));
  }
  await seedSchema1(scope, values);
  const migration = new V2RequestRetention(() => storage);
  await migration.initialize();
  while (await migration.maintain());
  await migration.close();
  const messages = cfg().messages;
  const transcript = legacyTranscriptFixture({
    publication: testPublication(messages),
    client: () => {
      throw new Error("No native read expected");
    },
    policy: messages,
    storage: () => storage,
    requestWaiting: (id) => id.startsWith("per_"),
    content: () => {},
    invalidated: () => {},
    diagnostic: () => {},
  });
  resources().defer("transcript", () => transcript.stop());
  const steps: boolean[] = [];
  const maintain = transcript.requests.maintain.bind(transcript.requests);
  transcript.requests.maintain = async () => {
    const more = await maintain();
    steps.push(more);
    return more;
  };
  await transcript.requests.initialize();
  transcript.maintainRequests();
  await waitFor(() => steps.at(-1), (more) => more === false);
  await transcript.requests.put(settled("s", "newest", 9_000));
  await waitFor(
    () => scope.get("requests/settled-count"),
    (count) => count === String(MAX_RETAINED_REQUESTS),
  );
  assertEquals(
    await transcript.requests.get("s", `done_${blocked}`),
    undefined,
    "The oldest answered record went",
  );
  assert(await transcript.requests.get("s", "per_0"));
  // A stopped and restarted transcript waits for its next inventory again.
  await transcript.stop();
  transcript.start();
  const settledSteps = steps.length;
  await transcript.requests.initialize();
  await transcript.requests.put(settled("s", "later", 9_001));
  assertEquals(scope.get("requests/settled-count"), "5001");
  assertEquals(steps.length, settledSteps);
  transcript.maintainRequests();
  await waitFor(
    () => scope.get("requests/settled-count"),
    (count) => count === String(MAX_RETAINED_REQUESTS),
  );
});

test("V2 records keep the first native ID that claims them", async () => {
  const { scope, storage } = await records("v2-lifecycle-claim-");
  let owner = new V2RequestRetention(() => storage);
  await owner.initialize();
  const value = settled("s", "failure:unnamed", 5);
  await owner.put(value);
  const page = await owner.page("s", undefined, 10);
  assertEquals(await owner.claim("s", "gone", "evt_1"), false);
  assertEquals(
    await Promise.all(
      ["evt_1", "evt_2"].map((id) => owner.claim("s", value.id, id)),
    ),
    [true, false],
  );
  // A writer that read the record before the claim does not undo it.
  await owner.put(value);
  await owner.close();
  owner = new V2RequestRetention(() => storage);
  await owner.initialize();
  assertEquals(await owner.claim("s", value.id, "evt_1"), true);
  assertEquals(await owner.claim("s", value.id, "evt_2"), false);
  assertEquals(await owner.page("s", undefined, 10), page);
  assertEquals(await owner.revision("s"), 0);
  assertEquals(scope.get("requests/settled-count"), "1");
});

test("V2 recount replaces a drifted count and follows writes behind its cursor", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-recount-");
  await seedSchema1(
    scope,
    Array.from({ length: 250 }, (_, n) => settled("s", `r${n}`, 1000 + n)),
  );
  scope.set("requests/settled-count", "17");
  const owner = new V2RequestRetention(() => storage);
  await owner.initialize();
  const state = () => JSON.parse(scope.get("requests/backfill") ?? "{}");
  while (state().phase !== "count" || !state().after) await owner.maintain();
  assertEquals(state().counted, LIFECYCLE_BATCH);
  await owner.put(settled("s", "behind", 1));
  await owner.put(settled("s", "ahead", 9999));
  assertEquals(state().counted, LIFECYCLE_BATCH + 1);
  await owner.retire("s", 9999);
  while (await owner.maintain());
  assertEquals(scope.get("requests/schema"), "2");
  assertEquals(all(agePrefix).length, 251);
  assertEquals(scope.get("requests/settled-count"), "251");
});

test("V2 writes to a record the backfill has not reached count its pointer once", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-ahead-");
  await seedSchema1(scope, [settled("s", "moved", 1), settled("s", "gone", 2)]);
  const owner = new V2RequestRetention(() => storage);
  await owner.initialize();
  await owner.put(settled("s", "moved", 5));
  assertEquals(all(agePrefix).length, 1);
  assertEquals(scope.get("requests/settled-count"), "1");
  await owner.retire("s", 2);
  assertEquals(all(agePrefix), []);
  assertEquals(scope.get("requests/settled-count"), "0");
});

test("V2 records staged before storage exists are counted once with the stored ones", async () => {
  const { all, scope, storage } = await records("v2-lifecycle-staged-");
  const first = new V2RequestRetention(() => storage);
  await first.initialize();
  for (const n of [1, 2, 3]) await first.put(settled("s", `r${n}`, n));
  await first.close();
  const area: { storage?: Storage } = {};
  const next = new V2RequestRetention(() => area.storage);
  await next.put(settled("s", "r3", 3));
  await next.put(settled("s", "r4", 4));
  area.storage = storage;
  await next.initialize();
  while (await next.maintain());
  assertEquals(all(agePrefix).length, 4);
  assertEquals(scope.get("requests/settled-count"), "4");
});

test("V2 request records have one owner per storage area until it closes", async () => {
  const { storage } = await records("v2-lifecycle-owner-");
  const owner = new V2RequestRetention(() => storage);
  await owner.initialize();
  await owner.put(settled("s", "one", 1));
  const other = new V2RequestRetention(() => storage);
  await assertRejects(() => other.initialize(), Error, "already have an owner");
  await assertRejects(
    () => other.put(settled("s", "two", 2)),
    Error,
    "already have an owner",
  );
  assert(await other.get("s", "one"), "Reading needs no ownership");
  await owner.close();
  await other.initialize();
  await other.put(settled("s", "two", 2));
});

test("age pointer keys order by time and round-trip hostile identifiers", () => {
  assertEquals(MAX_RETAINED_REQUESTS, 5000);
  const pointer = { created: 42, sessionID: "a/b %", id: "failure:x/y" };
  assertEquals(parseAgeKey(ageKey(pointer)), pointer);
  assert(
    ageKey({ ...pointer, created: 9 }) < ageKey({ ...pointer, created: 10 }),
  );
  assertEquals(parseAgeKey(`${agePrefix}junk`), undefined);
  assertEquals(parseRecordTail("s"), undefined);
  assertEquals(parseRecordTail("s/%zz"), undefined);
  assertEquals(parseRecordTail("s/a/b"), undefined);
  assertEquals(parseRecordTail("s%2F1/a"), { sessionID: "s/1", id: "a" });
});

test("backfill progress survives storage and restarts when unusable", () => {
  for (
    const state of [
      { phase: "pointers" },
      { phase: "pointers", after: "requests/identity/s/a" },
      { phase: "count", counted: 0 },
      { phase: "count", after: `${agePrefix}1`, counted: 100 },
    ] as const
  ) assertEquals(parseBackfill(JSON.stringify(state)), state);
  for (const broken of [undefined, "{", "null", "{}", '{"phase":"count"}']) {
    assertEquals(parseBackfill(broken), { phase: "pointers" });
  }
});

test("record age prefers the outcome, then the first observation", () => {
  assertEquals(
    recordAge({ observed: 5, outcome: { time: { created: 9 } } }),
    9,
  );
  assertEquals(recordAge({ observed: 5 }), 5);
  assertEquals(recordAge({}), 0);
  assertEquals(recordAge({ observed: NaN }), 0);
});

test("pointer deltas count only age pointers, up to an optional cursor", () => {
  const at = (created: number) => ageKey({ created, sessionID: "s", id: "a" });
  const writes: StorageWrite[] = [
    { kind: "put", key: at(1), value: "" },
    { kind: "put", key: at(5), value: "" },
    { kind: "delete", key: at(3) },
    { kind: "delete", key: "requests/identity/s/a" },
  ];
  assertEquals(pointerDelta(writes), 1);
  assertEquals(pointerDelta(writes, at(3)), 0);
  assertEquals(pointerDelta(writes, at(1)), 1);
  const counting = { phase: "count", after: at(1), counted: 7 } as const;
  assertEquals(recountAfter(counting, writes), { ...counting, counted: 8 });
  assertEquals(recountAfter({ phase: "pointers" }, writes), {
    phase: "pointers",
  });
  assertEquals(recountAfter(undefined, writes), undefined);
});

test("an unreadable record gives up the rows its remains still name", () => {
  const value = settled("s", "a", 5);
  const raw = JSON.stringify({ ...value, version: 9 });
  assertEquals(salvageRequest("s", "a", raw), {
    sessionID: "s",
    id: "a",
    outcome: value.outcome,
    position: value.position,
  });
  assertEquals(salvageRequest("s", "a", '{"observed":4}').observed, 4);
  for (const broken of [undefined, "{", "null", '{"outcome":{"id":1}}']) {
    assertEquals(salvageRequest("s", "a", broken), { sessionID: "s", id: "a" });
  }
  const keys = unreadableIndexKeys(salvageRequest("s", "a", raw), 5);
  assert(keys.some((key) => key.startsWith("requests/sequence/s/")));
  const bare = unreadableIndexKeys({ sessionID: "s", id: "a" }, 5);
  assertEquals(bare.length, 4);
  assert(bare.every((key) => keys.includes(key)));
});

test("an index row names its owner in both stored forms", () => {
  assertEquals(indexOwner(encodeIndexPointer("failure:a", 1.5)), "failure:a");
  assertEquals(
    indexOwner('{"id":"request:failure:a","parts":[]}'),
    "failure:a",
  );
  for (const nobody of ["{cut", "null", "7", "{}", '{"id":1}']) {
    assertEquals(indexOwner(nobody), undefined);
  }
});

test("a maintenance request during a run gets one more run after it", async () => {
  const stop = new AbortController();
  const gates: PromiseWithResolvers<void>[] = [];
  const request = maintenanceLoop(() => {
    const gate = Promise.withResolvers<void>();
    gates.push(gate);
    return gate.promise;
  }, stop.signal);
  const first = request();
  assertEquals(gates.length, 1);
  request();
  request();
  assertEquals(gates.length, 1, "Runs never overlap");
  gates[0].resolve();
  await waitFor(() => gates.length, (count) => count === 2);
  gates[1].resolve();
  await first;
  assertEquals(gates.length, 2);
  const again = request();
  assertEquals(gates.length, 3, "A finished loop starts again");
  request();
  stop.abort();
  gates[2].resolve();
  await again;
  assertEquals(gates.length, 3, "A stopped owner starts no further run");
});

test("request maintenance runs one step per tick, retries slowly and stops with its owner", async () => {
  assertEquals([0, 1, 2, 20].map(maintenanceDelay), [100, 200, 400, 60_000]);
  const waits: number[] = [], diagnostics: unknown[] = [];
  const outcomes = [true, "busy", "busy", true, false];
  const wait = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  await runRequestMaintenance(
    () => {
      const next = outcomes.shift()!;
      return typeof next === "string"
        ? Promise.reject(new Error(next))
        : Promise.resolve(next);
    },
    never,
    (error) => diagnostics.push(error),
    wait,
  );
  assertEquals(waits, [100, 100, 200, 400, 100]);
  assertEquals(diagnostics.length, 1);
  const stop = new AbortController();
  let steps = 0;
  const run = runRequestMaintenance(
    () => {
      steps++;
      return Promise.resolve(true);
    },
    stop.signal,
    () => {},
  );
  stop.abort();
  await run;
  assertEquals(steps, 0, "A stopped owner takes no further step");
});
