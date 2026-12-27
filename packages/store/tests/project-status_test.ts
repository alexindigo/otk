// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OtkDb, projectStatusMigrations, ProjectStatusStore } from "../mod.ts";

Deno.test("ProjectStatusStore persists per-user project status changes and validates inputs", async () => {
  const dir = await Deno.makeTempDir();
  const db = new OtkDb(dir, [projectStatusMigrations], {
    busyms: 5000,
    backgroundCheckpoint: false,
  });
  try {
    const store = new ProjectStatusStore(db);
    assertEquals(store.list("alice").size, 0);

    store.set("alice", "/repo", "working", 1000);
    store.set("alice", "/other", "none", 2000);
    store.set("bob", "/repo", "finished", 3000);

    assertEquals(
      store.list("alice"),
      new Map([
        ["/repo", { state: "working", since: 1000 }],
        ["/other", { state: "none", since: 2000 }],
      ]),
    );
    assertEquals(
      store.list("bob"),
      new Map([
        ["/repo", { state: "finished", since: 3000 }],
      ]),
    );

    store.set("alice", "/repo", "blocked", 4500.9);
    assertEquals(store.list("alice").get("/repo"), {
      state: "blocked",
      since: 4500,
    });

    assertThrows(() => store.set("alice", "/repo", "", 1000));
    assertThrows(() => store.set("alice", "/repo", "none", 0));
    assertThrows(() => store.set("alice", "/repo", "none", -5));
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
