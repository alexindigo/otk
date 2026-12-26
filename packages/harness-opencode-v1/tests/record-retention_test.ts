// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { V1RecordRetention } from "../record-retention.ts";
import { eventRecord } from "../records.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import { importInstanceRecords } from "../../../core/reports/instance-storage.ts";
import {
  legacyRecordStorage,
  testPluginRecords,
} from "../../../tests/support/record-storage.ts";

test("V1 request observations preserve raw evidence and terminal authority across transports", async () => {
  for (const kind of ["permission", "question"]) {
    const retained = new V1RecordRetention();
    const id = `${kind}:r`, sessionID = "opcv1-s";
    await retained.retainObservation(sessionID, id, { title: "inventory" }, 10);
    await retained.retainObservation(
      sessionID,
      id,
      { metadata: { native: "raw" } },
      20,
      true,
    );
    await retained.retainObservation(
      sessionID,
      id,
      { title: "normalized again" },
      30,
    );
    assertEquals((await retained.read(sessionID, id))?.request, {
      metadata: { native: "raw" },
    });
    assertEquals((await retained.read(sessionID, id))?.created, 10);
    const message = eventRecord("s", id, 10, `${kind}.replied`, {
      requestID: "r",
      reply: "reject",
    });
    await retained.retain({ id, sessionID, created: 10, message });
    const settled = await retained.read(sessionID, id);
    await retained.retainObservation(
      sessionID,
      id,
      { title: "late inventory" },
      40,
    );
    await retained.retainObservation(
      sessionID,
      id,
      { metadata: "late raw" },
      50,
      true,
    );
    assertEquals(await retained.read(sessionID, id), settled);
    assertEquals(await retained.readPage(sessionID, undefined, 10), [message]);
  }
});

test("V1 retained request outcomes and retry actions survive a restart beside an incompatible plugin", async () => {
  const root = await tempDir("v1-record-retention-");
  let db = testPluginRecords(root);
  try {
    const storage = legacyRecordStorage(db.store.scope("opencode-v1"));
    const retained = new V1RecordRetention(() => storage);
    await retained.open();
    const fake = db.store.scope("fake-plugin");
    fake.set("records/schema", "different-schema");
    const sid = "opcv1-s";
    for (
      const [id, type, data] of [
        ["permission:per", "permission.replied", {
          requestID: "per",
          reply: "reject",
        }],
        ["question:que", "question.rejected", { requestID: "que" }],
        ["retry:one", "session.retry", {
          attempt: 1,
          message: "Rate limited",
          next: 20,
          action: {
            reason: "limit",
            provider: "test",
            title: "Quota",
            message: "Try later",
            label: "Account",
            link: "https://example.com/account",
          },
        }],
      ] as const
    ) {
      const message = eventRecord("s", id, 10, type, data);
      await retained.retain({
        id,
        sessionID: sid,
        created: 10,
        request: { original: "kept" },
        message,
      });
      fake.set(
        `records/identity/${encodeURIComponent(sid)}/${encodeURIComponent(id)}`,
        "incompatible JSON from another harness",
      );
    }
    await db.close();
    db = testPluginRecords(root);
    const reopenedStorage = legacyRecordStorage(db.store.scope("opencode-v1"));
    const reopened = new V1RecordRetention(() => reopenedStorage);
    await reopened.open();
    assertEquals((await reopened.read(sid, "permission:per"))?.request, {
      original: "kept",
    });
    const rows = await reopened.readPage(sid, undefined, 2);
    assertEquals(rows.map((row) => row.id), ["retry:one", "question:que"]);
    assertEquals(
      (await reopened.readPage(sid, { created: 10, id: rows[1].id }, 2)).map(
        (row) => row.id,
      ),
      ["permission:per"],
    );
    assertEquals(
      db.store.scope("fake-plugin").get("records/schema"),
      "different-schema",
    );
    await reopened.retire(sid);
    assertEquals(await reopened.readPage(sid, undefined, 10), []);
    assertEquals(
      db.store.scope("fake-plugin").get(
        `records/identity/${encodeURIComponent(sid)}/retry%3Aone`,
      ),
      "incompatible JSON from another harness",
    );
  } finally {
    await db.close();
  }
});

test("V1 contract storage reopens retained request bodies and preserves native hydration keys on purge", async function retainedContractStorage() {
  const root = await tempDir("v1-contract-records-");
  const legacy = testPluginRecords(await tempDir("v1-legacy-records-"));
  const source = legacyRecordStorage(legacy.store.scope("opencode-v1"));
  const session = "opcv1-session", key = "question:pending";
  const message = eventRecord("session", key, 10, "question.rejected", {
    requestID: "pending",
  });
  const initial = openReaderStorage(root);
  const own = { signal: new AbortController().signal };
  try {
    const previous = new V1RecordRetention(() => source);
    await previous.open();
    await previous.retain({
      id: key,
      sessionID: session,
      created: 10,
      request: { title: "original" },
      message,
    });
    await importInstanceRecords(source, initial.storage, own);
    const records = new V1RecordRetention(() => initial.storage);
    await records.open();
    await records.retainObservation(
      session,
      key,
      { title: "late inventory" },
      20,
    );
    await initial.storage.put({
      key: "native-session/other",
      value: { title: "Separate metadata" },
    }, own);
    await records.drain();
  } finally {
    await initial.close();
  }
  const reopened = openReaderStorage(root);
  try {
    const records = new V1RecordRetention(() => reopened.storage);
    await records.open();
    assertEquals((await records.read(session, key))?.request, {
      title: "original",
    });
    assertEquals(await records.readPage(session, undefined, 1), [message]);
    await records.retire(session);
    await importInstanceRecords(source, reopened.storage, own);
    assertEquals(await records.readPage(session, undefined, 1), []);
    assertEquals(await records.read(session, key), undefined);
    assertEquals(
      await reopened.storage.get({ key: "native-session/other" }, own),
      { value: { title: "Separate metadata" } },
    );
  } finally {
    await reopened.close();
    await legacy.close();
  }
});
