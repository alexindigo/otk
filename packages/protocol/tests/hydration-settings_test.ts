// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { hydrationSettingsFrom } from "@otk/protocol";

Deno.test("optional hydration settings decode only two bounded integer leaves", () => {
  const valid = { recentSessionsPerProject: 1, tasksPageSize: 500 };
  assertEquals(hydrationSettingsFrom(valid), valid);
  for (const value of [undefined, null, [], {}, { ...valid, unknown: 2 }]) {
    assertEquals(hydrationSettingsFrom(value), undefined);
  }
  for (const leaf of Object.keys(valid)) {
    for (const value of [undefined, "20", true, 0, 501, 1.5, NaN, Infinity]) {
      assertEquals(
        hydrationSettingsFrom({ ...valid, [leaf]: value }),
        undefined,
      );
    }
  }
});
