// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { runServingTurn } from "@otk/harness";
import {
  beginSeedSlice,
  startupPhases,
  startupSlices,
} from "../../../core/startup-phases.ts";

Deno.test("pulse milestones and every slice use the same epoch and keep an ordered sequence", () => {
  const rows: Array<
    { phase: string; unixUs: number; slice?: number; rows?: number }
  > = [];
  const record = (_level: string, _event: string, row: unknown) => {
    rows.push(row as typeof rows[number]);
  };
  const milestone = startupPhases(record);
  const slice = startupSlices(record);
  milestone("native-ready");
  for (let index = 0; index < 2; index++) {
    slice("index:history-slice-start", 0);
    slice("index:observers", 1);
    slice("index:history-slice-end", 1, {
      rows: index,
      budgetUs: 8000,
      assemblyUs: 100,
      transactionUs: 600,
      publicationUs: 300,
    });
  }
  milestone("history-complete");
  slice("index:startup-packet-start", 0);
  slice("index:startup-packet", 1);
  assertEquals(rows.map(({ phase, slice }) => [phase, slice]), [
    ["native-ready", undefined],
    ["start", 1],
    ["end", 1],
    ["start", 2],
    ["end", 2],
    ["history-complete", undefined],
  ]);
  assertEquals(rows.map((row) => row.rows), [
    undefined,
    undefined,
    0,
    undefined,
    1,
    undefined,
  ]);
  for (let index = 0; index < rows.length; index++) {
    assert(Number.isSafeInteger(rows[index].unixUs));
    if (index) assert(rows[index].unixUs >= rows[index - 1].unixUs);
  }
});

Deno.test("seed slices distinguish prep and install without adding historical rows", async function seedSliceEvidence() {
  const phases: unknown[][] = [];
  const section = startupSlices((_level, event, detail) => {
    const row = detail as Record<string, unknown> | undefined;
    phases.push([event, row?.work, row?.phase, row?.slice, row?.rows]);
  });
  await runServingTurn(() => beginSeedSlice(section, "prepare", 4)());
  await runServingTurn(() => beginSeedSlice(section, "install", 4)());
  assertEquals(phases, [
    ["OTK startup seed slice", "prepare", "start", 1, undefined],
    ["OTK startup seed slice", "prepare", "end", 1, 0],
    ["OTK startup seed slice", "install", "start", 2, undefined],
    ["OTK startup seed slice", "install", "end", 2, 0],
  ]);
});
