// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { transcriptPaintWitness } from "../transcript-paint.ts";

Deno.test("transcript paint witness accepts metrics and never copies content", () => {
  const witness = {
    sessionID: "opcv1-ses_paint",
    temperature: "screen" as const,
    messageCount: 2,
    groupedKeysCount: 1,
    virtualRange: { start: 0, end: 1, mounted: 1 },
    scrollTop: 2.5,
    scrollHeight: 120,
    clientHeight: 100,
  };
  assertEquals(
    transcriptPaintWitness({
      ...witness,
      text: "private",
      virtualRange: { ...witness.virtualRange, keys: ["private"] },
    }),
    witness,
  );
  for (
    const invalid of [
      { sessionID: "invalid" },
      { temperature: "invalid" },
      { messageCount: -1 },
      { messageCount: 0, groupedKeysCount: 0 },
      { groupedKeysCount: -1 },
      { clientHeight: 0 },
      { scrollTop: Infinity },
      { virtualRange: { start: 1, end: 0, mounted: 2 } },
    ]
  ) assertEquals(transcriptPaintWitness({ ...witness, ...invalid }), undefined);
  const actionOnly = { ...witness, messageCount: 0 };
  assertEquals(transcriptPaintWitness(actionOnly), actionOnly);
  assertEquals(transcriptPaintWitness({ ...witness, virtualRange: null }), {
    ...witness,
    virtualRange: null,
  });
});
