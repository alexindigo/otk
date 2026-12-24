// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  OtkDb,
  pluginRetirementMigrations,
  PluginRetirements,
  pluginStorageMigrations,
  PluginStore,
} from "@otk/store";
import { startApplication } from "../../../application.ts";
import { InstanceDigest } from "../../../core/digest/runtime.ts";
import {
  openInstanceStorage,
  openReaderStorage,
  readAreaRecord,
  syncArea,
} from "../../../core/digest/reader-storage.ts";
import { providerAreaPath } from "../../../core/digest/provider-area.ts";
import { InstanceRegistry } from "../../../core/mod.ts";
import {
  importInstanceRecords,
  recordsImported,
} from "../../../core/reports/instance-storage.ts";
import { legacyRecordStorage } from "../../../core/reports/legacy-record-storage.ts";
import {
  areaOwnsRecords,
  NamespaceRetirement,
  RETIREMENT_BATCH,
  retirementDelay,
} from "../../../core/storage/namespace-retirement.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { resources, tempDir, test } from "../../support/resources.ts";
import { waitFor } from "../../support/wait-for.ts";
import { cfg, fixture } from "./support.ts";

const call = { signal: new AbortController().signal };
const reader = "test-reader";

async function serving(name: string) {
  const root = await tempDir(name);
  const db = new OtkDb(root, [
    pluginStorageMigrations,
    pluginRetirementMigrations,
  ], { busyms: 0 });
  resources().defer("serving store", () => db.closeAsync());
  const store = new PluginStore(db);
  return {
    root,
    records: new PluginRetirements(db),
    scope: store.scope.bind(store),
    fill(namespace: string, rows: number) {
      const scope = store.scope(namespace);
      scope.transaction(() => {
        for (let n = 0; n < rows; n++) {
          scope.set(`record/${String(n).padStart(6, "0")}`, "x");
        }
      });
    },
    left(namespace: string): number {
      return Number(
        db.connection.prepare(
          "SELECT count(*) AS n FROM plugin_storage WHERE namespace=?",
        ).get(namespace)!.n,
      );
    },
  };
}

async function exists(path: string): Promise<boolean> {
  return !!await Deno.stat(path).catch(() => undefined);
}

/** The production import, into the instance's own area. */
async function importInto(
  statePath: string,
  scope: ReturnType<PluginStore["scope"]>,
): Promise<string> {
  const area = openInstanceStorage(statePath, reader);
  try {
    await importInstanceRecords(legacyRecordStorage(scope), area.storage, call);
  } finally {
    area.close();
  }
  return providerAreaPath(statePath, reader);
}

function quiet() {
  const diagnostics: string[] = [];
  return {
    diagnostics,
    diagnostic(text: string, error?: unknown) {
      diagnostics.push(
        error === undefined ? text : `${text}: ${(error as Error).name}`,
      );
    },
  };
}

test("an area owns the records only while the file at its path carries the marker", async () => {
  const root = await tempDir("area-marker-");
  const area = join(root, "area"), other = join(root, "other");
  assertEquals(readAreaRecord(area, recordsImported), undefined);
  assertEquals(areaOwnsRecords(area), false);
  assertEquals(await exists(area), false, "Looking must not create an area");
  const open = openReaderStorage(area);
  try {
    assertEquals(areaOwnsRecords(area), false, "No marker yet");
    await open.storage.put({ key: recordsImported, value: "true" }, call);
    assertEquals(areaOwnsRecords(area), false, "Only the exact marker counts");
    await open.storage.put({ key: recordsImported, value: true }, call);
    assertEquals(areaOwnsRecords(area), true);
    openReaderStorage(other).close();
    for (const suffix of ["-wal", "-shm"]) {
      await Deno.remove(join(area, "otk.db" + suffix)).catch(() => {});
    }
    await Deno.rename(join(other, "otk.db"), join(area, "otk.db"));
    assertEquals(
      (await open.storage.get({ key: recordsImported }, call)).value,
      true,
      "The open connection still sees the replaced file",
    );
    assertEquals(areaOwnsRecords(area), false);
  } finally {
    open.close();
  }
  await Deno.writeTextFile(join(area, "otk.db"), "not a database".repeat(99));
  assertThrows(() => areaOwnsRecords(area));
});

test("without its own marker a namespace is kept, whatever other areas hold", async () => {
  const { root, records, fill, left, scope } = await serving("retire-own-");
  fill("one", 5);
  fill("two", 5);
  fill("three", 5);
  const { diagnostics, diagnostic } = quiet();
  const one = await importInto(join(root, "one"), scope("one"));
  const two = join(root, "two");
  openInstanceStorage(two, reader).close();
  const owner = new NamespaceRetirement(records, {
    diagnostic,
    wait: () => Promise.resolve(),
  });
  owner.retire("two", providerAreaPath(two, reader));
  owner.retire("three", providerAreaPath(join(root, "three"), reader));
  owner.retire("one", one);
  for (let n = 0; n < 5; n++) await owner.step();
  assertEquals([left("one"), left("two"), left("three")], [0, 5, 5]);
  assertEquals(records.completed("one"), true);
  assertEquals(records.completed("two"), false);
  assertEquals(records.completed("three"), false);
  assertEquals(diagnostics.length, 2);
  await owner.close();
});

test("each step removes one bounded batch, and a restart resumes until completion", async () => {
  const { root, records, fill, left, scope } = await serving("retire-steps-");
  const rows = 2 * RETIREMENT_BATCH + 10;
  fill("old", rows);
  fill("instance:other", 20);
  const area = await importInto(join(root, "state"), scope("old"));
  const first = new NamespaceRetirement(records, {
    ...quiet(),
    wait: (_ms, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason))
      ),
  });
  first.retire("old", area);
  assertEquals(left("old"), rows, "Asking removes nothing by itself");
  await first.step();
  assertEquals(left("old"), rows - RETIREMENT_BATCH);
  await first.close();
  first.retire("late", area);
  assertEquals(left("old"), rows - RETIREMENT_BATCH);

  const steps: number[] = [];
  const next = new NamespaceRetirement(records, {
    ...quiet(),
    wait: (ms) => {
      assertEquals(ms, 100);
      steps.push(left("old"));
      return Promise.resolve();
    },
  });
  next.retire("old", area);
  await waitFor(() => records.completed("old"), Boolean);
  assertEquals(steps, [RETIREMENT_BATCH + 10, 10]);
  assertEquals(left("old"), 0);
  assertEquals(left("instance:other"), 20);
  await next.close();
  // The area still serves every copied record.
  assertEquals(readAreaRecord(area, "record/000000"), "x");
  assertEquals(
    readAreaRecord(area, `record/${String(rows - 1).padStart(6, "0")}`),
    "x",
  );
});

test("an area lost during the drain stops it, and the next start copies what is left first", async () => {
  const { root, records, fill, left, scope } = await serving("retire-lost-");
  const rows = RETIREMENT_BATCH + 10;
  fill("old", rows);
  const state = join(root, "state");
  const area = await importInto(state, scope("old"));
  const { diagnostics, diagnostic } = quiet();
  const owner = new NamespaceRetirement(records, {
    diagnostic,
    wait: () => Promise.resolve(),
  });
  owner.retire("old", area);
  await owner.step();
  assertEquals(left("old"), 10);
  await Deno.remove(area, { recursive: true });
  await owner.step();
  await owner.step();
  assertEquals(left("old"), 10);
  assertEquals(records.completed("old"), false);
  assertEquals(diagnostics.length, 1, "It stops instead of retrying");
  assertEquals(await exists(area), false);

  await importInto(state, scope("old"));
  assertEquals(readAreaRecord(area, "record/000000"), undefined);
  assertEquals(
    readAreaRecord(area, `record/${String(rows - 1).padStart(6, "0")}`),
    "x",
  );
  owner.retire("old", area);
  await owner.step();
  assertEquals(left("old"), 0);
  assertEquals(records.completed("old"), true);
  await owner.close();
});

test("an unreadable area keeps its namespace, is retried slowly and does not hold up others", async () => {
  assertEquals([0, 1, 2, 20].map(retirementDelay), [100, 200, 400, 60_000]);
  const { root, records, fill, left, scope } = await serving("retire-bad-");
  fill("bad", 5);
  fill("good", 5);
  const good = await importInto(join(root, "good"), scope("good"));
  const bad = join(root, "bad");
  await Deno.mkdir(bad);
  await Deno.writeTextFile(join(bad, "otk.db"), "not a database".repeat(99));
  const { diagnostics, diagnostic } = quiet();
  const waits: number[] = [];
  const owner = new NamespaceRetirement(records, {
    diagnostic,
    wait: (ms) => {
      waits.push(ms);
      // The good namespace is done after two steps; then only the bad one fails.
      if (waits.length === 6) void owner.close();
      return Promise.resolve();
    },
  });
  owner.retire("bad", bad);
  owner.retire("good", good);
  await waitFor(() => waits.length >= 6, Boolean);
  await owner.close();
  assertEquals(waits, [100, 200, 100, 200, 400, 800]);
  assertEquals([left("bad"), left("good")], [5, 0]);
  assertEquals(diagnostics.length, 2, "One report per run of failures");
});

test("a store failure keeps the namespace for a later try", async () => {
  const { root, records, fill, left, scope } = await serving("retire-fail-");
  fill("old", 5);
  const area = await importInto(join(root, "state"), scope("old"));
  let failing = true;
  const owner = new NamespaceRetirement({
    completed: (namespace) => {
      if (failing) throw new Error("store failed");
      return records.completed(namespace);
    },
    removeBatch: records.removeBatch.bind(records),
  }, { ...quiet(), wait: () => new Promise(() => {}) });
  owner.retire("old", area);
  await assertRejects(() => owner.step(), Error, "store failed");
  assertEquals(left("old"), 5);
  failing = false;
  await owner.step();
  assertEquals(left("old"), 0);
});

test("the area is on disk before the first removal, once per request", async () => {
  const { root, records, fill, left, scope } = await serving("retire-sync-");
  fill("old", RETIREMENT_BATCH + 10);
  const area = await importInto(join(root, "state"), scope("old"));
  const events: string[] = [];
  let failing = true;
  const owner = new NamespaceRetirement({
    completed: records.completed.bind(records),
    removeBatch(namespace, limit) {
      events.push("remove");
      return records.removeBatch(namespace, limit);
    },
  }, {
    ...quiet(),
    wait: () => new Promise(() => {}),
    async sync(path) {
      assertEquals(path, area);
      events.push("sync");
      if (failing) throw new Error("disk failed");
      await syncArea(path);
    },
  });
  owner.retire("old", area);
  await assertRejects(() => owner.step(), Error, "disk failed");
  assertEquals(left("old"), RETIREMENT_BATCH + 10);
  failing = false;
  await owner.step();
  await owner.step();
  assertEquals(events, ["sync", "sync", "remove", "remove"]);
  assertEquals(records.completed("old"), true);
});

test("syncing an area needs its log only when there is one", async () => {
  const area = await tempDir("area-sync-");
  await syncArea(area);
  const open = openReaderStorage(area);
  try {
    await open.storage.put({ key: "record", value: 1 }, call);
    assertEquals(await exists(join(area, "otk.db-wal")), true);
    await syncArea(area);
    assertEquals(await open.storage.get({ key: "record" }, call), { value: 1 });
  } finally {
    open.close();
  }
  await assertRejects(
    () => syncArea(join(area, "otk.db")),
    "Any other failure must stop the removal",
  );
});

test("a started host retires exactly its own namespace, and a later start does not repeat it", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  const kind = "test";
  const rows = (db: OtkDb) =>
    db.connection.prepare(
      "SELECT namespace, count(*) AS n FROM plugin_storage GROUP BY namespace ORDER BY namespace",
    ).all().map(({ namespace, n }) => [namespace, n]);
  const open = () =>
    new OtkDb(root, [pluginStorageMigrations, pluginRetirementMigrations], {
      busyms: 1000,
    });
  const seeded = open();
  for (const name of [kind, "instance:other"]) {
    new PluginStore(seeded).scope(name).set("record", name);
  }
  await seeded.closeAsync();

  for (const start of ["first", "second"]) {
    const digest = new InstanceDigest({ id: "host", digestStatePath: root }, {
      provider: reader,
      policy: settings.digest,
      reads: {},
    }, () => {});
    let superseded = () => Promise.resolve();
    const app = await startApplication(
      settings,
      new InstanceRegistry(
        { id: "host", kind, pluginNamespace: kind },
        {
          capabilities: {},
          storage(records, retire) {
            superseded = async () => {
              await importInto(root, records);
              retire!();
            };
          },
          core: {
            kind,
            version: "1",
            start: () => Promise.resolve(),
            stop: () => Promise.resolve(),
            subscriptions() {},
            getSession: () => Promise.reject(new Error("unused")),
            identities: () => Promise.resolve([]),
            listChildren: () => Promise.resolve([]),
            listSessions: () =>
              Promise.resolve({
                items: [],
                older: null,
                generation: "fixture",
              }),
            listMessages: (id) => Promise.resolve(fixturePage(id)),
            createSession: () => Promise.reject(new Error("unused")),
          },
        },
        digest,
      ),
      root,
    );
    const db = open();
    try {
      await superseded();
      await waitFor(() => new PluginRetirements(db).completed(kind), Boolean);
      assertEquals(rows(db), [["instance:other", 1]], start);
      assertEquals(
        readAreaRecord(providerAreaPath(root, reader), "record"),
        kind,
      );
    } finally {
      await app.stop();
      await db.closeAsync();
    }
  }
});
