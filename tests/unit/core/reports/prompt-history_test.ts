// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { historyEntry as decodeHistory } from "../../../../core/reports/capability-data.ts";

Deno.test("reported prompt history distinguishes bounded, start-only, and absent ranges", function testReportedRanges() {
  const entry = decodeHistory({
    input: "",
    mode: "normal",
    time: 1,
    parts: [
      {
        kind: "file",
        source: "path",
        path: "/p/a.ts",
        range: { start: 3, end: 3 },
      },
      { kind: "file", source: "path", path: "/p/a.ts", from: 3 },
      { kind: "file", source: "path", path: "/p/a.ts" },
    ],
  });
  assertEquals(
    entry.parts.map(function range(part) {
      return part.kind === "file" && part.source === "path"
        ? part.range
        : undefined;
    }),
    [{ start: 3, end: 3 }, { start: 3 }, undefined],
  );
});
