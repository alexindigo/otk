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
  owner.end("session", key.message, part, "corrected\n");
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
