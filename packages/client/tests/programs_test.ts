// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { createPrograms } from "../programs.ts";
import { operationFailureNote } from "../failure-features.ts";
import type { Note } from "../notifications.ts";

Deno.test("an execution merge reports its difference through the shared notification owner", () => {
  const notes: (Note | undefined)[] = [];
  const programs = createPrograms(undefined, (report) => {
    notes.push(operationFailureNote(report));
  }, "fixture");
  programs.receive({
    t: "execution.conflict",
    survivor: "a",
    retired: "b",
    survivorName: "Active project",
    retiredName: "Retired project",
    directory: "/work",
    kept: { mode: "inherit" },
    discarded: { mode: "container", template: "work" },
  });
  assertEquals(
    notes.map((
      note,
    ) => [note?.kind, note?.lifetime, note?.body, note?.operation]),
    [[
      "conflict",
      "sticky",
      "Active project kept its setting: Inherit. Retired project used Container: work; that setting was not applied. Existing sessions stay where they run.",
      { sidecarId: "fixture", directory: "/work", taskID: undefined },
    ]],
  );
});

Deno.test("programs replicate one complete membership revision per connection", async () => {
  const programs = createPrograms();
  assertEquals(programs.ready, false);
  const first = {
    t: "programs" as const,
    revision: 7,
    auto: true,
    programs: [{
      id: "chosen",
      name: "Chosen",
      named: true,
      origin: "user" as const,
    }],
    members: { p: { program: "chosen", by: "user" as const } },
  };
  programs.receive(first);
  assertEquals(programs.ready, true);
  assertEquals(programs.auto, true);
  assertEquals(programs.member("p"), { id: "chosen", by: "user" });
  programs.receive({ ...first, revision: 6, auto: false, members: {} });
  assertEquals(programs.auto, true);
  const settled = programs.settled(8);
  programs.receive({ ...first, revision: 8, auto: false, members: {} });
  await settled;
  assertEquals(programs.auto, false);
  assertEquals(programs.member("p"), undefined);
  const detached = assertRejects(() => programs.settled(9));
  programs.stop();
  await detached;
  assertEquals(programs.ready, false);
  programs.receive({ ...first, revision: 1 });
  assertEquals(programs.member("p"), { id: "chosen", by: "user" });
});
