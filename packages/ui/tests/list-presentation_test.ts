// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ContextAction } from "@otk/client";
import { commandRows } from "../components/list-presentation.ts";
Deno.test("menu separator projections preserve exact command references through removal and reordering", () => {
  const actions = [
    { id: "one", key: "one", title: "One", args: {}, destructive: false },
    { id: "two", key: "two", title: "Two", args: {}, destructive: false },
    {
      id: "delete",
      key: "delete",
      title: "Delete",
      args: {},
      destructive: true,
    },
  ] satisfies ContextAction[];
  const [original] = commandRows([actions]), deleted = original[2];
  assertEquals(original.map((row) => row.separator), [false, false, true]);
  assertEquals(
    commandRows([[actions[2], actions[0]]])[0].map((row) => row.separator),
    [false, false],
  );
  assertEquals(
    commandRows([[], actions.slice(0, 2), [], [actions[2]], []]).map((rows) =>
      rows.map((row) => row.separator)
    ),
    [[false, false], [true]],
  );
  assertEquals(commandRows([]), []);
  assertEquals(deleted.separator, true);
  assertEquals(deleted.action === actions[2], true);
});
