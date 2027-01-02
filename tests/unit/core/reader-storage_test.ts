// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
import {
  createReaderStorage,
  openInstanceStorage,
  openReaderStorage,
} from "../../../core/digest/reader-storage.ts";
import {
  DEFAULT_READER_WAKE_PREFIXES,
  shouldWakeReaderForStorageKeys,
} from "../../../core/digest/bridge.ts";
import { legacyRecordStorage } from "../../../core/reports/legacy-record-storage.ts";
import { tempDir, test } from "../../support/resources.ts";
import { importInstanceRecords } from "../../../core/reports/instance-storage.ts";

test("shared storage wakes its reader only once a blocked write has committed", async function testStorageWriteWake() {
  const path = await tempDir("reader-storage-wake-");
  let lock: DatabaseSync | undefined;
  let wakes = 0, waits = 0;
  const area = openReaderStorage(path, {
    busy: { busyms: 1000, retryms: 1 },
    committed() {
      wakes++;
    },
    async wait<T>(readiness: Promise<T>): Promise<T> {
      waits++;
      assertEquals(wakes, 0);
      lock!.exec("ROLLBACK");
      return await readiness;
    },
  });
  try {
    lock = new DatabaseSync(join(path, "otk.db"));
    lock.exec("BEGIN IMMEDIATE");
    const call = { signal: new AbortController().signal };
    await area.storage.put({ key: "native/hint", value: "ready" }, call);
    assertEquals([waits, wakes], [1, 1]);
    assertEquals(await area.storage.get({ key: "native/hint" }, call), {
      value: "ready",
    });
  } finally {
    lock?.close();
    await area.close();
  }
});

test("adapter and reader share a durable namespace unique to the instance", async function testInstanceStorage() {
  const root = await tempDir("reader-instance-");
  const statePath = join(root, "first");
  const reader = openInstanceStorage(statePath, "test-reader");
  const adapter = openInstanceStorage(statePath, "test-reader");
  const other = openInstanceStorage(join(root, "second"), "test-reader");
  const call = { signal: new AbortController().signal };
  const key = "native-session/test";
  try {
    try {
      await reader.storage.put(
        { key, value: { id: "test", title: "Native" } },
        call,
      );
    } finally {
      await reader.close();
    }
    assertEquals(await adapter.storage.get({ key }, call), {
      value: { id: "test", title: "Native" },
    });
    assertEquals(await other.storage.get({ key }, call), {});
  } finally {
    await adapter.close();
    await other.close();
  }
});

test("instance record import keeps worker records and does not restore removed legacy entries", async function testInstanceRecordImport() {
  const root = await tempDir("instance-record-import-");
  const prior = openReaderStorage(join(root, "legacy"));
  const shared = openInstanceStorage(join(root, "new"), "test-reader");
  const call = { signal: new AbortController().signal };
  try {
    await prior.storage.put({ key: "retained/item", value: "original" }, call);
    await prior.storage.put(
      { key: "native-session/test", value: "stale" },
      call,
    );
    await shared.storage.put(
      { key: "native-session/test", value: "current" },
      call,
    );
    await importInstanceRecords(prior.storage, shared.storage, call);
    assertEquals(await shared.storage.get({ key: "retained/item" }, call), {
      value: "original",
    });
    assertEquals(
      await shared.storage.get({ key: "native-session/test" }, call),
      { value: "current" },
    );
    await shared.storage.delete({ key: "retained/item" }, call);
    await importInstanceRecords(prior.storage, shared.storage, call);
    assertEquals(await shared.storage.get({ key: "retained/item" }, call), {});
  } finally {
    await shared.close();
    await prior.close();
  }
});

Deno.test("reader records survive generation close inside their own area", async function testStorage() {
  const root = await Deno.makeTempDir();
  const { signal } = new AbortController();
  const call = { signal };
  const first = openReaderStorage(join(root, "first"));
  const second = openReaderStorage(join(root, "second"));
  try {
    const { storage } = first;
    await storage.put({ key: "batch/a", value: { revision: 1 } }, call);
    await storage.batch({
      writes: [
        { kind: "put", key: "batch/b", value: 2 },
        { kind: "put", key: "batch/c", value: 3 },
      ],
    }, call);
    assertEquals(await storage.get({ key: "batch/a" }, call), {
      value: { revision: 1 },
    });
    assertEquals(await second.storage.get({ key: "batch/a" }, call), {});
    const page = await storage.scan({ prefix: "batch/", limit: 2 }, call);
    assertEquals(page, {
      items: [
        { key: "batch/a", value: { revision: 1 } },
        { key: "batch/b", value: 2 },
      ],
      cursor: "batch/b",
    });
    assertEquals(
      await storage.scan({ prefix: "batch/", cursor: page.cursor }, call),
      {
        items: [{ key: "batch/c", value: 3 }],
      },
    );
    await assertRejects(() =>
      storage.batch({
        writes: [
          { kind: "delete", key: "batch/b" },
          { kind: "put", key: "bad", value: undefined },
        ],
      }, call), TypeError);
    assertEquals(await storage.get({ key: "batch/b" }, call), { value: 2 });
    await storage.delete({ key: "batch/b" }, call);
  } finally {
    await second.close();
    await first.close();
    const reloaded = openReaderStorage(join(root, "first"));
    try {
      assertEquals(await reloaded.storage.get({ key: "batch/a" }, call), {
        value: { revision: 1 },
      });
      assertEquals(await reloaded.storage.get({ key: "batch/b" }, call), {});
    } finally {
      await reloaded.close();
      await Deno.remove(root, { recursive: true });
    }
  }
});

test("legacy provider-scoped settled request records migrate into reader storage via importInstanceRecords", async function testLegacyRequestMigration() {
  const root = await tempDir("legacy-request-migration-");
  const legacyDb = new OtkDb(join(root, "serving"), [pluginStorageMigrations], {
    busyms: 0,
  });
  const shared = openInstanceStorage(join(root, "state"), "legacy-provider");
  const call = { signal: new AbortController().signal };
  const key = "requests/tst-ses_old/identity/form_legacy";
  const record = JSON.stringify({
    version: 1,
    id: "form_legacy",
    sessionID: "tst-ses_old",
    outcome: {
      id: "request:form_legacy",
      role: "assistant",
      time: { created: 10 },
      parts: [],
    },
  });
  try {
    const scope = new PluginStore(legacyDb).scope("legacy-provider");
    scope.set("requests/schema", "1");
    scope.set(key, record);
    await importInstanceRecords(
      legacyRecordStorage(scope),
      shared.storage,
      call,
    );
    assertEquals(await shared.storage.get({ key }, call), { value: record });
    assertEquals(await shared.storage.get({ key: "requests/schema" }, call), {
      value: "1",
    });
  } finally {
    await shared.close();
    await legacyDb.close();
  }
});

test("createReaderStorage retries SQLITE_BUSY on get and scan", async function testReadBusyRetry() {
  const root = await tempDir("reader-storage-read-busy-");
  const db = new OtkDb(root, [pluginStorageMigrations], { busyms: 0 });
  const realScope = new PluginStore(db).scope("reader");
  realScope.set("k/1", JSON.stringify({ n: 1 }));
  realScope.set("k/2", JSON.stringify({ n: 2 }));
  let getFailures = 1;
  let scanFailures = 1;
  let waits = 0;
  const busyError = () =>
    Object.assign(new Error("database is locked"), {
      code: "ERR_SQLITE_ERROR",
    });
  const wrappedScope: ReturnType<PluginStore["scope"]> = {
    get(key) {
      if (getFailures > 0) {
        getFailures--;
        throw busyError();
      }
      return realScope.get(key);
    },
    set(key, value) {
      realScope.set(key, value);
    },
    delete(key) {
      realScope.delete(key);
    },
    scan(options) {
      if (scanFailures > 0) {
        scanFailures--;
        throw busyError();
      }
      return realScope.scan(options);
    },
    transaction(fn) {
      return realScope.transaction(fn);
    },
  };
  const storage = createReaderStorage(wrappedScope, {
    busy: { busyms: 1000, retryms: 1 },
    async wait<T>(readiness: Promise<T>): Promise<T> {
      waits++;
      return await readiness;
    },
  });
  const call = { signal: new AbortController().signal };
  try {
    assertEquals(await storage.get({ key: "k/1" }, call), { value: { n: 1 } });
    assertEquals(waits, 1);
    assertEquals(getFailures, 0);
    const scanned = await storage.scan({ prefix: "k/", limit: 10 }, call);
    assertEquals(scanned, {
      items: [
        { key: "k/1", value: { n: 1 } },
        { key: "k/2", value: { n: 2 } },
      ],
    });
    assertEquals(waits, 2);
    assertEquals(scanFailures, 0);
  } finally {
    await db.close();
  }
});

test("openReaderStorage forwards committed put keys and stays silent on delete-only batches", async function testCommittedKeys() {
  const root = await tempDir("reader-storage-committed-keys-");
  const seen: string[][] = [];
  const area = openReaderStorage(root, {
    committed(keys) {
      seen.push([...keys]);
    },
  });
  const call = { signal: new AbortController().signal };
  try {
    await area.storage.put(
      { key: "native.delivery.t-1", value: { seq: 1 } },
      call,
    );
    await area.storage.batch(
      {
        writes: [
          { kind: "put", key: "requests/migration", value: "phase" },
          { kind: "delete", key: "native.delivery.t-1" },
        ],
      },
      call,
    );
    await area.storage.batch(
      {
        writes: [{ kind: "delete", key: "requests/migration" }],
      },
      call,
    );
    assertEquals(seen, [
      ["native.delivery.t-1"],
      ["requests/migration"],
    ]);
  } finally {
    await area.close();
  }
});

test("shouldWakeReaderForStorageKeys uses a positive allowlist with optional prefix override", function testReaderWakeAllowlist() {
  assertEquals(DEFAULT_READER_WAKE_PREFIXES, ["native.delivery."]);
  assertEquals(shouldWakeReaderForStorageKeys(["native.delivery.t-1"]), true);
  assertEquals(
    shouldWakeReaderForStorageKeys([
      "requests/migration",
      "native.delivery.t-2",
    ]),
    true,
  );
  assertEquals(shouldWakeReaderForStorageKeys([]), false);
  assertEquals(
    shouldWakeReaderForStorageKeys([
      "requests/migration",
      "requests/settled-count",
      "requests/timeline/s/k",
    ]),
    false,
  );
  assertEquals(shouldWakeReaderForStorageKeys(["records/schema"]), false);
  assertEquals(
    shouldWakeReaderForStorageKeys(["helper-edges/1/s/m/c"]),
    false,
  );
  assertEquals(shouldWakeReaderForStorageKeys(["native-session/s"]), false);
  assertEquals(
    shouldWakeReaderForStorageKeys(["catalogs.directory.config"]),
    false,
  );
  assertEquals(
    shouldWakeReaderForStorageKeys(["host/legacy-records-imported"]),
    false,
  );
  assertEquals(
    shouldWakeReaderForStorageKeys(["custom-plugin/state"]),
    false,
  );
  const customPrefixes = ["native.delivery.", "custom.wake."];
  assertEquals(
    shouldWakeReaderForStorageKeys(["custom.wake.1"], customPrefixes),
    true,
  );
  assertEquals(
    shouldWakeReaderForStorageKeys(["requests/migration"], customPrefixes),
    false,
  );
});
