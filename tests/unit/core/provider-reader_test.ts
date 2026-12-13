// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { ReaderHost } from "@otk/contract";
import { type HistoryEntry, type TurnTiming, UsageLedger } from "@otk/protocol";
import {
  createProviderReader,
  providerReaderMembers,
  readProviderMember,
  readProviderUsage,
} from "../../../core/digest/provider-reader.ts";

Deno.test("A10 identity batches preserve directory, ancestry and missing keys", async function testIdentityRead() {
  const resolved = {
    id: "test-found",
    directory: "/work",
    parentID: "test-parent",
  };
  const keys = [resolved.id, "test-missing"];
  const reader = createProviderReader({
    discover() {
      throw new Error("Not a scan");
    },
    detail() {
      throw new Error("Not a usage read");
    },
    close() {},
    readers: {
      "identity.batch": function identity({ ids }) {
        assertEquals(ids, keys);
        return Promise.resolve([resolved]);
      },
    },
  })({ setup: {}, host: {} as ReaderHost });
  const signal = new AbortController().signal;
  const rows = await readProviderMember(
    "identity.batch",
    { ids: keys },
    function read(input) {
      assertEquals(input.member, "sessions.identities");
      return reader.read!(input, { signal });
    },
    function legacy() {
      throw new Error("Declared identity read must go through A10");
    },
  );
  assertEquals(rows, [resolved]);
});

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
    detail() {
      throw new Error("Not a detail read");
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

Deno.test("usage.get round-trips turn-wide timing separately from call timing", async function testUsageRead() {
  const id = "test-usage", turnID = "turn";
  const { signal } = new AbortController();
  const ledger = new UsageLedger(id, [{
    id: "model-call",
    turnID,
    model: { provider: "p", model: "m" },
    cost: null,
    completed: true,
    time: { start: 10, end: 20 },
    timing: { state: "known", start: 10, end: 20, workingMs: 6 },
    tokens: {
      input: 3,
      output: null,
      reasoning: null,
      cache: { read: 0, write: 0 },
    },
    tools: [{ id: "tool", name: "read", summary: "test label" }],
  }], "reported");
  const snapshot = ledger.detail(turnID, 14);
  const reader = createProviderReader({
    discover() {
      throw new Error("Not a scan");
    },
    detail(session, turn, owned) {
      assertEquals([session, turn, owned], [id, turnID, signal]);
      return Promise.resolve(snapshot);
    },
    close() {},
    readers: {},
  })({ setup: {}, host: {} as ReaderHost });
  assertEquals(providerReaderMembers.includes("usage.get"), true);
  for (
    const timing of [
      undefined,
      { state: "known", start: 9, end: 22, workingMs: 8 },
      { state: "active", start: 9, workingMs: 8 },
      {
        state: "unknown",
        start: 9,
        end: 22,
        terminal: true,
        reason: "migration",
        explanation: "Native clock lost",
      },
    ] satisfies (TurnTiming | undefined)[]
  ) {
    if (timing) snapshot.summary.timing = timing;
    const detail = await readProviderUsage(
      id,
      turnID,
      async function read(input) {
        assertEquals(input, { member: "usage.get", input: { id, turnID } });
        const { turnID: _turnID, cost: _cost, ...fact } = snapshot.calls[0];
        const value = await reader.read!(input, { signal });
        assertEquals(value, {
          calls: [fact],
          aggregation: "reported",
          ...(timing && { timing }),
        });
        return { served: true, value };
      },
      function revision() {
        return snapshot.revision;
      },
    );
    assertEquals(detail, snapshot);
  }
  await assertRejects(
    () =>
      readProviderUsage(id, turnID, function unserved() {
        return Promise.resolve({ served: false });
      }, function revision() {
        return 0;
      }),
    Error,
    "Reader did not serve declared member",
  );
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

Deno.test("A10 history keeps absent, open-ended, and single-line references distinct", async function testPathRanges() {
  const path = { kind: "file", source: "path", path: "notes.txt" } as const;
  const entry: HistoryEntry = {
    input: "read notes",
    mode: "normal",
    time: 1,
    parts: [path, { ...path, range: { start: 3 } }, {
      ...path,
      range: { start: 3, end: 3 },
    }],
  };
  const reader = createProviderReader({
    discover() {
      throw new Error("Not a scan");
    },
    detail() {
      throw new Error("Not a usage read");
    },
    close() {},
    readers: {
      "history.list": function list() {
        return Promise.resolve([entry]);
      },
    },
  })({ setup: {}, host: {} as ReaderHost });
  const signal = new AbortController().signal;
  const result = await readProviderMember(
    "history.list",
    {},
    async function read(input) {
      const facts = await reader.read!(input, { signal });
      assertEquals(facts, {
        items: [{
          ...entry,
          parts: [path, { ...path, from: 3 }, entry.parts[2]],
        }],
      });
      return facts;
    },
    function legacy() {
      throw new Error("Declared read must go through A10");
    },
  );
  assertEquals(result, [entry]);
});
