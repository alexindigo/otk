// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
  prefsMigrations,
} from "@otk/store";

Deno.test("compute-targets migration upgrades an existing DB, persists across reopen, and cascades grants on target removal", async () => {
  const dir = await Deno.makeTempDir({ prefix: "compute-targets-db-" });
  let tick = 1000;
  function open(withTargets: boolean) {
    return new OtkDb(
      dir,
      [
        prefsMigrations,
        ...(withTargets ? [computeTargetsMigrations] : []),
      ],
      { busyms: 5000 },
    );
  }
  try {
    let db = open(false);
    db.close();

    db = open(true);
    const store = new ComputeTargetsStore(db, () => ++tick);
    let notifications = 0;
    store.listen(() => notifications++);

    assertThrows(() =>
      db.write((tx) => {
        store.upsert({
          id: "vm-a",
          label: "VM A",
          provider: "libvirt-local",
          config: { domain: "vm-a" },
          capabilities: {},
        }, tx);
        throw new Error("rollback");
      })
    );
    assertEquals(notifications, 0);
    assertEquals(store.list(), []);

    const created = store.upsert({
      id: "vm-a",
      label: "VM A",
      provider: "libvirt-local",
      config: { uri: "qemu:///session", domain: "vm-a" },
      capabilities: { lifecycle: { start: true } },
    });
    assertEquals(created.revision, 1);
    assertEquals(created.createdAt, created.updatedAt);
    assertEquals(notifications, 1);

    const updated = store.upsert({
      id: "vm-a",
      label: "VM A Updated",
      provider: "libvirt-local",
      config: { uri: "qemu:///session", domain: "vm-a", workspace: "/work" },
      capabilities: { lifecycle: { start: true, stop: true } },
    });
    assertEquals(updated.revision, 2);
    assertEquals(updated.createdAt, created.createdAt);
    assertEquals(updated.updatedAt > created.updatedAt, true);
    assertEquals(notifications, 2);

    const programScope = { kind: "program", id: "prog-1" } as const;
    const projectScope = { kind: "project", id: "proj-1" } as const;
    const otherScope = { kind: "other", id: "other" } as const;

    assertEquals(store.grant(programScope, "vm-a"), true);
    assertEquals(store.grant(programScope, "vm-a"), false);
    assertEquals(store.grant(projectScope, "vm-a"), true);
    assertEquals(store.grant(otherScope, "vm-a"), true);
    assertEquals(store.isGranted(programScope, "vm-a"), true);
    assertEquals(store.grantsForScope(programScope), ["vm-a"]);
    assertEquals(store.grantsForTarget("vm-a").length, 3);

    assertThrows(() => store.grant(programScope, "missing-target"));

    assertEquals(store.revoke(projectScope, "vm-a"), true);
    assertEquals(store.revoke(projectScope, "vm-a"), false);
    assertEquals(store.isGranted(projectScope, "vm-a"), false);

    db.close();
    db = open(true);
    try {
      const reopened = new ComputeTargetsStore(db, () => ++tick);
      assertEquals(reopened.get("vm-a")?.label, "VM A Updated");
      assertEquals(reopened.get("vm-a")?.revision, 2);
      assertEquals(reopened.isGranted(programScope, "vm-a"), true);
      assertEquals(reopened.isGranted(otherScope, "vm-a"), true);
      assertEquals(reopened.isGranted(projectScope, "vm-a"), false);

      assertEquals(reopened.remove("vm-a"), true);
      assertEquals(reopened.remove("vm-a"), false);
      assertEquals(reopened.grants(), []);
      assertEquals(reopened.isGranted(programScope, "vm-a"), false);
      assertEquals(reopened.isGranted(otherScope, "vm-a"), false);

      const recreated = reopened.upsert({
        id: "vm-a",
        label: "VM A Fresh",
        provider: "libvirt-local",
        config: { uri: "qemu:///session", domain: "vm-a" },
        capabilities: {},
      });
      assertEquals(recreated.revision, 1);
      assertEquals(reopened.grants(), []);
      assertEquals(reopened.isGranted(programScope, "vm-a"), false);
    } finally {
      db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
