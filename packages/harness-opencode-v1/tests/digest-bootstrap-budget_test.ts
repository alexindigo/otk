// SPDX-License-Identifier: LGPL-3.0-only
import {
  hostedRegistration,
  testAdmission,
} from "../../../tests/support/hosted-registration.ts";
import { V1SessionCache } from "../session-cache.ts";
import { opencodeV1SessionID as ids } from "../ids.ts";
import { openReaderStorage } from "../../../core/digest/reader-storage.ts";
import { hydratedFacts } from "../hydrated-facts.ts";
import { assertEquals } from "@std/assert";
import { hostedIndex } from "../../../tests/support/hosted-registration.ts";
import type { NativeSessionMetadata } from "../session-metadata.ts";
import { registration } from "../registration.ts";
import { cfg } from "../../../tests/support/config.ts";
import { bounded, tempDir, test } from "../../../tests/support/resources.ts";

test("selected digest bootstrap prepares attention and publishes metadata within its injected row budget", async () => {
  const root = await tempDir("metadata-budget-");
  const settings = cfg();
  settings.harness.db = root + "/absent.db";
  settings.digest.publishrows = 2;
  const index = hostedIndex();
  let tick = 0, preparing = false, historyReads = 0;
  const prepared = new Map<number, Set<string>>();
  const clone = globalThis.structuredClone;
  globalThis.structuredClone = (value, options) => {
    if (preparing && value && typeof value === "object" && "digest" in value) {
      historyReads++;
    }
    return clone(value, options);
  };
  const entries: NativeSessionMetadata[] = Array.from(
    { length: 8 },
    (_, n) => ({
      id: `opcv1-ses_${n}`,
      ...(n ? { parentID: `opcv1-ses_${n - 1}` } : {}),
      title: `Row ${n}`,
      directory: "/p",
      projectID: "p",
      archived: false,
      timeCreated: 1,
      timeUpdated: 2,
      status: "idle",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    }),
  );
  const native = new Map(entries.map((entry) => [ids.decode(entry.id), entry]));
  const records = openReaderStorage(root);
  await hydratedFacts(records.storage).remember(
    entries,
    new AbortController().signal,
  );
  for (const entry of entries) index.upsertMetadata(entry);
  const readRow = V1SessionCache.prototype.row;
  V1SessionCache.prototype.row = function observePreparation(id) {
    const entry = readRow.call(this, id);
    if (!entry) return;
    const attention = entry.attention;
    Object.defineProperty(entry, "attention", {
      enumerable: true,
      get() {
        const ids = prepared.get(tick) ?? new Set<string>();
        if (preparing) {
          ids.add(entry.id);
          prepared.set(tick, ids);
        }
        return attention;
      },
    });
    return entry;
  };
  const declared = registration(
    settings,
    (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/global/health") {
        return Promise.resolve(Response.json({ version: "1" }));
      }
      if (path === "/session/status") {
        preparing = true;
        return Promise.resolve(Response.json({}));
      }
      const raw = native.get(path.slice("/session/".length));
      if (path.startsWith("/session/") && raw) {
        return Promise.resolve(Response.json({
          id: ids.decode(raw.id),
          parentID: raw.parentID && ids.decode(raw.parentID),
          title: raw.title,
          directory: raw.directory,
          projectID: raw.projectID,
          time: { created: raw.timeCreated, updated: raw.timeUpdated },
        }));
      }
      if (path === "/permission") return Promise.resolve(Response.json([]));
      if (path === "/question") {
        return Promise.resolve(
          Response.json([{ id: "q", sessionID: "ses_7", questions: [] }]),
        );
      }
      assertEquals(path, "/global/event");
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                {
                  once: true,
                },
              );
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${
                    JSON.stringify({
                      payload: { type: "server.connected", properties: {} },
                    })
                  }\n\n`,
                ),
              );
            },
          }),
        ),
      );
    },
  );
  const rows = new Map<number, number>(), ready = Promise.withResolvers<void>();
  const packets: number[] = [];
  const adapter = hostedRegistration(
    {
      ...declared,
      create(context) {
        const report = context.report;
        return declared.create({
          ...context,
          get storage() {
            return context.storage;
          },
          get catalogSnapshots() {
            return context.catalogSnapshots;
          },
          report: {
            ...report,
            sessions(packet) {
              if (packet.upsert?.length) packets.push(packet.upsert.length);
              report.sessions(packet);
            },
          },
        });
      },
    },
    settings.messages,
    undefined,
    records.storage,
    undefined,
    testAdmission,
  );
  const pulse = setInterval(() => tick++, 0);
  const record = (count: number) =>
    rows.set(tick, (rows.get(tick) ?? 0) + count);
  try {
    await adapter.core.start({
      index,
      retainedTerminalSessions: () => entries.map((entry) => entry.id),
      connection() {},
      indexReset: (entries) => {
        preparing = false;
        record(entries.length);
        index.resetMetadata(entries);
      },
      indexUpsert: (entry) => {
        preparing = false;
        record(1);
        index.upsertMetadata(entry);
      },
      indexRemove() {},
      content() {},
      bootstrapComplete: () => ready.resolve(),
      invalidate() {},
    });
    await bounded("budgeted native metadata bootstrap", ready.promise);
    assertEquals([...index.values()].length, 8);
    for (let n = 0; n < 8; n++) {
      const attention = index.get(`opcv1-ses_${n}`)!.attention;
      assertEquals(attention.questions, n === 7 ? 1 : 0);
      assertEquals(attention.childQuestions, n === 7 ? 0 : 1);
    }
    assertEquals(
      {
        withinBudget: Math.max(...[...prepared.values()].map((ids) =>
          ids.size
        )) <= 2,
        historyReads,
      },
      { withinBudget: true, historyReads: 0 },
      "Catalog preparation must yield within its row budget without copying turn history",
    );
    assertEquals([...rows.values()].reduce((a, b) => a + b, 0), 8);
    assertEquals(packets, [2, 2, 2, 2]);
    assertEquals(
      Math.max(...rows.values()) <= 2,
      true,
      JSON.stringify([...rows]),
    );
  } finally {
    preparing = false;
    globalThis.structuredClone = clone;
    V1SessionCache.prototype.row = readRow;
    clearInterval(pulse);
    try {
      await adapter.core.stop();
    } finally {
      await records.close();
    }
  }
});
