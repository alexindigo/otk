// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  openInstanceStorage,
  openReaderStorage,
} from "../../../core/digest/reader-storage.ts";
import { tempDir, test } from "../../support/resources.ts";
import { importInstanceRecords } from "../../../core/reports/instance-storage.ts";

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
      reader.close();
    }
    assertEquals(await adapter.storage.get({ key }, call), {
      value: { id: "test", title: "Native" },
    });
    assertEquals(await other.storage.get({ key }, call), {});
  } finally {
    adapter.close();
    other.close();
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
    shared.close();
    prior.close();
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
    second.close();
    first.close();
    const reloaded = openReaderStorage(join(root, "first"));
    try {
      assertEquals(await reloaded.storage.get({ key: "batch/a" }, call), {
        value: { revision: 1 },
      });
      assertEquals(await reloaded.storage.get({ key: "batch/b" }, call), {});
    } finally {
      reloaded.close();
      await Deno.remove(root, { recursive: true });
    }
  }
});
