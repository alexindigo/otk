// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ReaderHost } from "@otk/contract";
import {
  createProviderReader,
  readProviderMember,
} from "../../../core/digest/provider-reader.ts";

Deno.test("provider scans report bounded session facts and positive delivery evidence", async function testScan() {
  const reports: unknown[] = [], changes: unknown[] = [];
  let closed = false;
  const host: ReaderHost = {
    generation: 7,
    dataDir: "/unused",
    storage: {
      get: () => Promise.resolve({}),
      put: () => Promise.resolve({}),
      delete: () => Promise.resolve({}),
      scan: () => Promise.resolve({ items: [] }),
      batch: () => Promise.resolve({}),
    },
    log() {},
    report(input) {
      reports.push(
        input.sessions?.map((entry) => ({
          id: entry.id,
          delivered: entry.activity?.delivered,
        })),
      );
    },
    sourceChanged(input) {
      changes.push(input);
    },
  };
  const delivered = {
    parentID: "test-parent",
    receipt: "receipt",
    terminal: 42,
  };
  const make = createProviderReader({
    discover(signal, limit, changed) {
      assertEquals(limit, 3);
      if (reports.length) changed?.();
      signal.throwIfAborted();
      return Promise.resolve({
        entries: [{
          id: "test-child",
          title: "Test",
          directory: "/fixture",
          projectID: "p",
          timeCreated: 1,
          timeUpdated: 2,
          status: "idle",
          archived: false,
          attention: {
            permissions: 0,
            questions: 0,
            childPermissions: 0,
            childQuestions: 0,
          },
        }],
        complete: reports.length > 0,
      });
    },
    delivered(ids) {
      return ids.map((id) => ({ id, delivered }));
    },
    close() {
      closed = true;
    },
    readers: {},
  });
  const reader = make({ setup: {}, host });
  const { signal } = new AbortController();
  const budget = { items: 3 };
  const first = await reader.scan({ budget }, { signal });
  const second = await reader.scan({ cursor: first.cursor, budget }, {
    signal,
  });
  assertEquals([first.done, second.done], [false, true]);
  assertEquals(reports, [[{ id: "test-child", delivered }], [{
    id: "test-child",
    delivered,
  }]]);
  assertEquals(changes, [{ reason: "native source replaced" }]);
  await reader.close({}, { signal });
  assertEquals(closed, true);
});

Deno.test("legacy chunks consume the matching A10 attachment result", async function testAttachment() {
  const ref = { messageID: "m", partID: "p" };
  assertEquals(
    await readProviderMember(
      "history.attachments",
      { refs: [ref] },
      function read(input) {
        assertEquals(input, {
          member: "history.attachments",
          input: { refs: [{ message: "m", part: "p" }] },
        });
        return Promise.resolve({
          items: [{
            ref: { message: "m", part: "p" },
            attachment: { name: "p", mime: "text/plain", dataBase64: "eA==" },
          }],
        });
      },
      function legacy() {
        throw new Error("Declared read must go through A10");
      },
    ),
    [{
      ref,
      part: {
        kind: "file",
        source: "upload",
        name: "p",
        mime: "text/plain",
        dataBase64: "eA==",
      },
    }],
  );
});
