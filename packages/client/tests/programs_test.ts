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

Deno.test("createPrograms records tab-created empty programs atomically across both frame orders and retires them", async () => {
  for (const order of ["reply-first", "broadcast-first"] as const) {
    let seq = 0;
    const inflight: Array<{
      resolve: (value: unknown) => void;
    }> = [];
    const programs = createPrograms(undefined, undefined, "local", undefined, {
      connection: () => ({
        base: new URL("http://localhost:8080/"),
        principal: "u1",
        requests: { clientID: "c1" },
        rpc: {
          intent: () => ({ clientID: "c1", key: `k${++seq}` }),
          call: () =>
            new Promise((resolve) => {
              inflight.push({ resolve });
            }),
        },
      } as unknown as import("../connection.ts").SidecarConnection),
      order: () => {},
    });
    const baseFrame = {
      t: "programs" as const,
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    };
    programs.receive(baseFrame);
    const createdFrame = {
      ...baseFrame,
      revision: 2,
      programs: [{
        id: "real-1",
        name: "Fresh",
        named: true,
        origin: "user" as const,
      }],
    };
    const promise = programs.mutate("programs.create", { name: "Fresh" });
    // Optimistically pending right after mutate.
    assertEquals(programs.programs.map((p) => p.id), ["pending:k1"]);
    await Promise.resolve();
    if (order === "broadcast-first") {
      programs.receive(createdFrame);
      // Pending still present, real-1 not marked created yet -> no duplicate.
      assertEquals(programs.createdProgram!("real-1"), false);
      assertEquals(
        programs.programs.some((p) => p.id === "pending:k1"),
        true,
      );
      inflight[0].resolve({
        id: "real-1",
        revision: 2,
        projection: { programs: createdFrame },
      });
    } else {
      inflight[0].resolve({
        id: "real-1",
        revision: 2,
        projection: { programs: createdFrame },
      });
    }
    await promise;
    assertEquals(programs.createdProgram!("real-1"), true);
    assertEquals(programs.programs.map((p) => p.id), ["real-1"]);
    programs.retireCreatedProgram!("real-1");
    assertEquals(programs.createdProgram!("real-1"), false);
  }
});

Deno.test("createPrograms preserves retirement when retireCreatedProgram runs before a delayed create reply", async () => {
  for (const withProjection of [true, false] as const) {
    let seq = 0;
    const inflight: Array<{ resolve: (value: unknown) => void }> = [];
    const programs = createPrograms(undefined, undefined, "local", undefined, {
      connection: () => ({
        base: new URL("http://localhost:8080/"),
        principal: "u1",
        requests: { clientID: "c1" },
        rpc: {
          intent: () => ({ clientID: "c1", key: `k${++seq}` }),
          call: () =>
            new Promise((resolve) => {
              inflight.push({ resolve });
            }),
        },
      } as unknown as import("../connection.ts").SidecarConnection),
      order: () => {},
    });
    const baseFrame = {
      t: "programs" as const,
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    };
    programs.receive(baseFrame);
    const createdFrame = {
      ...baseFrame,
      revision: 2,
      programs: [{
        id: "real-1",
        name: "Fresh",
        named: true,
        origin: "user" as const,
      }],
    };
    const promise = programs.mutate("programs.create", { name: "Fresh" });
    await Promise.resolve();
    // Broadcast arrives first; program gains and loses its first project while create reply is still held.
    programs.receive(createdFrame);
    programs.retireCreatedProgram!("real-1");
    inflight[0].resolve(
      withProjection
        ? { id: "real-1", revision: 2, projection: { programs: createdFrame } }
        : { id: "real-1", revision: 2 },
    );
    await promise;
    assertEquals(
      programs.createdProgram!("real-1"),
      false,
      `delayed reply (withProjection=${withProjection}) must not restore retired empty exemption`,
    );
  }
});
