// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { NativeTextReports } from "../transcript-reports.ts";

Deno.test("V1 reports text positions only after an explicit native start", function testNativeTextReports() {
  const reports: Parameters<NativeTextReports["send"]>[1][] = [];
  const owner = new NativeTextReports(function collect(_session, facts) {
    reports.push(facts);
  });
  const part = { id: "part", kind: "text" } as const;
  const key = { message: "message", part: part.id };
  assertEquals(owner.append("session", key.message, part.id, "orphan"), false);
  owner.start("session", key.message, part, "a😀");
  owner.start("session", key.message, part, "a😀");
  assertEquals(owner.append("session", key.message, part.id, "\n"), true);
  assertEquals(owner.openSource("session", key.message, part.id), "a😀\n");
  owner.disconnect();
  assertEquals(owner.openSource("session", key.message, part.id), undefined);
  owner.end("session", key.message, part, "corrected\n");
  assertEquals(owner.openSource("session", key.message, part.id), undefined);
  assertEquals(owner.source("session", key.message, part.id), "corrected\n");
  assertEquals(owner.append("session", key.message, part.id, "orphan"), false);
  assertEquals(reports, [{
    upsert: { parts: [{ message: key.message, part }] },
    append: [{ ...key, offset: 0, text: "a😀" }],
  }, {
    append: [{ ...key, offset: 3, text: "\n" }],
  }, {
    upsert: { parts: [{ message: key.message, part }] },
    final: [{ key, text: "corrected\n", kind: part.kind }],
  }]);
  owner.start("session", key.message, part, "new");
  owner.release("session");
  assertEquals(owner.append("session", key.message, part.id, "stale"), false);
});

Deno.test("V1 starts snapshot offsets at the native cut, then advances by reported text", function testSnapshotOffsets() {
  const offsets: number[] = [];
  const owner = new NativeTextReports(function collect(_session, facts) {
    offsets.push(...(facts.append ?? []).map(function offset(value) {
      return value.offset;
    }));
  });
  const key = { message: "reply", part: "text" };
  owner.snapshot("session", { messages: [] }, [{ ...key, text: "a😀" }]);
  assertEquals(owner.append("session", key.message, key.part, "!"), true);
  assertEquals(owner.append("session", key.message, key.part, "\n"), true);
  assertEquals(offsets, [0, 3, 4]);
  assertEquals(owner.source("session", key.message, key.part), "a😀!\n");
  assertEquals(owner.source("other", key.message, key.part), undefined);
});

Deno.test("V1 reconnect discards an old offset and rebases to the new native snapshot", function testReconnectOffsets() {
  const offsets: number[] = [];
  const owner = new NativeTextReports(function collect(_session, facts) {
    offsets.push(...(facts.append ?? []).map(function offset(value) {
      return value.offset;
    }));
  });
  const key = { message: "reply", part: "text" };
  owner.start(
    "session",
    key.message,
    { kind: "text", id: key.part },
    "old text",
  );
  owner.release();
  assertEquals(owner.append("session", key.message, key.part, "stale"), false);
  owner.snapshot("session", { messages: [] }, [{ ...key, text: "new" }]);
  assertEquals(owner.append("session", key.message, key.part, "!"), true);
  assertEquals(offsets, [0, 0, 3]);
  assertEquals(owner.source("session", key.message, key.part), "new!");
});
