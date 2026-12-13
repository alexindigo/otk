// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { historyEntry, historyEntryFact } from "../history-mapping.ts";
import { eventRecord, recordReference } from "../records.ts";
import { transcriptMessageFact } from "../transcript-facts.ts";

Deno.test("V1 request outcomes retain their native activity body across the report boundary", function testV1RecordFact() {
  const record = recordReference(eventRecord(
    "session",
    "question:q",
    5,
    "question.replied",
    { message: "**Accepted**" },
  ));
  const fact = transcriptMessageFact(record);
  assertEquals(fact.parts[0].activity?.body, "**Accepted**");
  const [part] = record.parts;
  assert(part.kind === "external");
  assertEquals(fact.parts[0].source, part.source);
});

Deno.test("V1 reports distinguish bounded, start-only, and absent prompt line ranges", function testNativeRanges() {
  const entry = historyEntry("prompt", 1, [
    { id: "bounded", type: "file", url: "file:///p/a.ts?start=3&end=3" },
    { id: "start", type: "file", url: "file:///p/a.ts?start=3" },
    { id: "whole", type: "file", url: "file:///p/a.ts" },
  ]);
  assert(entry);
  assertEquals(
    historyEntryFact(entry).parts.map(function limits(part) {
      return [part.range, part.from];
    }),
    [[{ start: 3, end: 3 }, undefined], [undefined, 3], [undefined, undefined]],
  );
});
