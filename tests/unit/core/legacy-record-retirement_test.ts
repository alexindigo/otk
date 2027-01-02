// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Storage } from "@otk/contract";
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import { legacyRecordStorage } from "../../../core/reports/legacy-record-storage.ts";
import {
  DEFAULT_RETIRE_CHUNK_SIZE,
  DEFAULT_RETIRE_YIELD_MS,
  retireLegacyInstanceRecords,
} from "../../../core/reports/instance-storage.ts";
import { tempDir, test } from "../../support/resources.ts";

async function fixture() {
  const root = await tempDir("legacy-retirement-");
  const db = new OtkDb(root, [pluginStorageMigrations], { busyms: 0 });
  const plugins = new PluginStore(db);
  const previous = legacyRecordStorage(plugins.scope("old-instance"));
  const current = openReaderStorage(root + "/current");
  const controller = new AbortController();
  const call = { signal: controller.signal };
  return {
    previous,
    current: current.storage,
    plugins,
    controller,
    call,
    async close() {
      await current.close();
      await db.close();
    },
  };
}

test("legacy retirement requires an exact import marker and short-circuits retired namespaces", async () => {
  const f = await fixture();
  try {
    await f.previous.put({ key: "record", value: "bytes" }, f.call);
    const untouched: Storage = {
      ...f.previous,
      scan() {
        throw new Error("Must not scan");
      },
    };
    for (const value of [undefined, false, "true", 1]) {
      if (value !== undefined) {
        await f.current.put(
          { key: "host/legacy-records-imported", value },
          f.call,
        );
      }
      assertEquals(
        await retireLegacyInstanceRecords(untouched, f.current, f.call),
        {
          deleted: 0,
          retired: false,
        },
      );
    }
    await f.current.put(
      { key: "host/legacy-records-imported", value: true },
      f.call,
    );
    await f.current.put(
      { key: "host/legacy-records-retired", value: true },
      f.call,
    );
    assertEquals(
      await retireLegacyInstanceRecords(untouched, f.current, f.call),
      {
        deleted: 0,
        retired: true,
      },
    );
    assertEquals(await f.previous.get({ key: "record" }, f.call), {
      value: "bytes",
    });
  } finally {
    await f.close();
  }
});

test("legacy retirement deletes bounded chunks cooperatively and marks only after an empty scan", async () => {
  const f = await fixture();
  try {
    assertEquals(DEFAULT_RETIRE_CHUNK_SIZE, 128);
    assertEquals(DEFAULT_RETIRE_YIELD_MS, 15);
    for (let i = 0; i < 5; i++) {
      await f.previous.put({ key: `record/${i}`, value: "bytes" }, f.call);
    }
    f.plugins.scope("other-instance").set("keep", "other");
    f.plugins.scope("otk-plugin:test").set("keep", "plugin");
    await f.current.put(
      { key: "host/legacy-records-imported", value: true },
      f.call,
    );
    const scans: number[] = [], batches: number[] = [];
    let yielded = false;
    const previous: Storage = {
      ...f.previous,
      async scan(input, call) {
        const page = await f.previous.scan(input, call);
        scans.push(page.items.length);
        assertEquals(input.limit, 2);
        if (scans.length === 2) assertEquals(yielded, true);
        assertEquals(
          await f.current.get({ key: "host/legacy-records-retired" }, call),
          {},
        );
        return page;
      },
      async batch(input, call) {
        batches.push(input.writes.length);
        const result = await f.previous.batch(input, call);
        if (batches.length === 1) setTimeout(() => yielded = true, 0);
        return result;
      },
    };
    assertEquals(
      await retireLegacyInstanceRecords(previous, f.current, f.call, {
        chunkSize: 2,
        yieldMs: 1,
      }),
      { deleted: 5, retired: true },
    );
    assertEquals(scans, [2, 2, 1, 0]);
    assertEquals(batches, [2, 2, 1]);
    assertEquals(
      await f.current.get({ key: "host/legacy-records-retired" }, f.call),
      { value: true },
    );
    assertEquals(f.plugins.scope("other-instance").get("keep"), "other");
    assertEquals(f.plugins.scope("otk-plugin:test").get("keep"), "plugin");
  } finally {
    await f.close();
  }
});

test("legacy retirement aborts its yield without a marker and resumes remaining rows", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 3; i++) {
      await f.previous.put({ key: `record/${i}`, value: "bytes" }, f.call);
    }
    await f.current.put(
      { key: "host/legacy-records-imported", value: true },
      f.call,
    );
    const previous: Storage = {
      ...f.previous,
      async batch(input, call) {
        const result = await f.previous.batch(input, call);
        setTimeout(() => f.controller.abort(), 0);
        return result;
      },
    };
    await assertRejects(
      () =>
        retireLegacyInstanceRecords(previous, f.current, f.call, {
          chunkSize: 1,
          yieldMs: 1000,
        }),
      DOMException,
      "abort",
    );
    const call = { signal: new AbortController().signal };
    assertEquals(
      await f.current.get({ key: "host/legacy-records-retired" }, call),
      {},
    );
    assertEquals(
      await retireLegacyInstanceRecords(f.previous, f.current, call, {
        chunkSize: 1,
        yieldMs: 0,
      }),
      { deleted: 2, retired: true },
    );
    await assertRejects(
      () => retireLegacyInstanceRecords(f.previous, f.current, f.call),
      DOMException,
    );
  } finally {
    await f.close();
  }
});

test("legacy retirement validates batch and yield options before deleting", async () => {
  const f = await fixture();
  try {
    await f.current.put(
      { key: "host/legacy-records-imported", value: true },
      f.call,
    );
    for (const chunkSize of [0, -1, 1.5, Infinity]) {
      await assertRejects(
        () =>
          retireLegacyInstanceRecords(f.previous, f.current, f.call, {
            chunkSize,
          }),
        TypeError,
      );
    }
    for (const yieldMs of [-1, 1.5, Infinity]) {
      await assertRejects(
        () =>
          retireLegacyInstanceRecords(f.previous, f.current, f.call, {
            yieldMs,
          }),
        TypeError,
      );
    }
  } finally {
    await f.close();
  }
});
