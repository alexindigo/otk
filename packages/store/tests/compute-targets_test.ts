// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
  prefsMigrations,
  programsMigrations,
  ProgramStore,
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
    await db.close();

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

    await db.close();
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
      await db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ProgramStore remove and dismiss revoke all compute target grants for that program scope", async () => {
  const dir = await Deno.makeTempDir({ prefix: "compute-targets-program-" });
  const db = new OtkDb(dir, [programsMigrations, computeTargetsMigrations], {
    busyms: 5000,
  });
  try {
    const targets = new ComputeTargetsStore(db);
    const programs = new ProgramStore(db, undefined, targets);
    targets.upsert({
      id: "vm-a",
      label: "VM A",
      provider: "libvirt-local",
      config: { domain: "vm-a" },
      capabilities: {},
    });
    targets.upsert({
      id: "vm-b",
      label: "VM B",
      provider: "libvirt-local",
      config: { domain: "vm-b" },
      capabilities: {},
    });

    const manualID = programs.create("local", "Manual");
    const autoID = programs.ensureAuto("local", "owner-org");
    const keptID = programs.create("local", "Kept");
    const manualScope = { kind: "program", id: manualID } as const;
    const autoScope = { kind: "program", id: autoID } as const;
    const keptScope = { kind: "program", id: keptID } as const;
    const otherScope = { kind: "other", id: "other" } as const;

    targets.grant(manualScope, "vm-a");
    targets.grant(manualScope, "vm-b");
    targets.grant(autoScope, "vm-a");
    targets.grant(keptScope, "vm-a");
    targets.grant(otherScope, "vm-b");

    programs.remove("local", manualID);
    assertEquals(targets.grantsForScope(manualScope), []);
    assertEquals(targets.grantsForScope(autoScope), ["vm-a"]);
    assertEquals(targets.grantsForScope(keptScope), ["vm-a"]);
    assertEquals(targets.grantsForScope(otherScope), ["vm-b"]);

    programs.dismiss("local", autoID);
    assertEquals(targets.grantsForScope(autoScope), []);
    assertEquals(targets.grantsForScope(keptScope), ["vm-a"]);
    assertEquals(targets.grantsForScope(otherScope), ["vm-b"]);
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("compute-targets 001->002 upgrade preserves Slice 1 rows, migrates __otkMode, enforces ON DELETE RESTRICT, quotas, and single-flight CAS", async () => {
  const dir = await Deno.makeTempDir({ prefix: "compute-targets-v2-" });
  const v1Only = {
    feature: computeTargetsMigrations.feature,
    migrations: [computeTargetsMigrations.migrations[0]],
  };
  let now = 10_000;
  try {
    // Seed a v1-only DB with Slice 1 static target, legacy __otkMode pool row, and grants.
    let db = new OtkDb(dir, [v1Only], { busyms: 5000 });
    db.connection.prepare(
      `INSERT INTO compute_targets(
        id, label, provider, config_json, capabilities_json,
        revision, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, 1, 100, 100)`,
    ).run(
      "static-1",
      "Static Target",
      "fake-vm",
      JSON.stringify({ workspace: "/work" }),
      JSON.stringify({ lifecycle: { start: true } }),
    );
    db.connection.prepare(
      `INSERT INTO compute_targets(
        id, label, provider, config_json, capabilities_json,
        revision, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, 2, 100, 200)`,
    ).run(
      "pool-legacy",
      "Legacy Pool",
      "fake-vm",
      JSON.stringify({ workspace: "/pool", __otkMode: "pool" }),
      JSON.stringify({}),
    );
    db.connection.prepare(
      `INSERT INTO target_scope_grants(scope_kind, scope_id, target_id, granted_at)
       VALUES('program', 'prog-1', 'static-1', 150)`,
    ).run();
    await db.close();

    // Reopen with v2 migration applied.
    db = new OtkDb(dir, [computeTargetsMigrations], { busyms: 5000 });
    try {
      const store = new ComputeTargetsStore(db, () => (now += 100));
      const staticRow = store.get("static-1");
      assertEquals(staticRow?.mode, "static");
      assertEquals(staticRow?.label, "Static Target");
      assertEquals(
        store.isGranted({ kind: "program", id: "prog-1" }, "static-1"),
        true,
      );
      assertEquals(store.get("pool-legacy")?.mode, "pool");

      // Durable installation ID persists across reopens.
      const installID = store.installation();
      assertEquals(installID.length > 0, true);
      assertEquals(store.installation(), installID);

      // Reserve fork intents against a pool with pool cap = 2, scope cap = 1.
      const scopeA = { kind: "program", id: "prog-a" } as const;
      const scopeB = { kind: "program", id: "prog-b" } as const;

      const notPool = store.reserveForkIntent({
        id: "f-00000001",
        poolID: "static-1",
        provider: "fake-vm",
        ownerScope: scopeA,
        label: "Fork 0",
        ttlExpiresAt: now + 60_000,
        maxPoolInstances: 2,
        maxScopeInstances: 1,
      });
      assertEquals(notPool, { ok: false, reason: "not_a_pool" });

      const r1 = store.reserveForkIntent({
        id: "f-11111111",
        poolID: "pool-legacy",
        provider: "fake-vm",
        ownerScope: scopeA,
        label: "Fork A1",
        ttlExpiresAt: now + 1000,
        maxPoolInstances: 2,
        maxScopeInstances: 1,
        initialDestroyMeta: { provider: "fake-vm", tag: "f-11111111" },
      });
      assertEquals(r1.ok, true);
      if (r1.ok) {
        assertEquals(r1.fork.state, "creating");
        assertEquals(r1.fork.externalRef, undefined);
      }

      // Second fork for same scope hits scope_limit atomically.
      const r2ScopeCap = store.reserveForkIntent({
        id: "f-22222222",
        poolID: "pool-legacy",
        provider: "fake-vm",
        ownerScope: scopeA,
        label: "Fork A2",
        ttlExpiresAt: now + 5000,
        maxPoolInstances: 2,
        maxScopeInstances: 1,
      });
      assertEquals(r2ScopeCap, { ok: false, reason: "scope_limit" });

      // Scope B can reserve second slot (multiple NULL external_ref allowed by UNIQUE!).
      const r2 = store.reserveForkIntent({
        id: "f-22222222",
        poolID: "pool-legacy",
        provider: "fake-vm",
        ownerScope: scopeB,
        label: "Fork B1",
        ttlExpiresAt: now + 5000,
        maxPoolInstances: 2,
        maxScopeInstances: 1,
      });
      assertEquals(r2.ok, true);

      // Third fork hits pool_limit atomically.
      const r3PoolCap = store.reserveForkIntent({
        id: "f-33333333",
        poolID: "pool-legacy",
        provider: "fake-vm",
        ownerScope: { kind: "other", id: "other" },
        label: "Fork C1",
        ttlExpiresAt: now + 5000,
        maxPoolInstances: 2,
        maxScopeInstances: 1,
      });
      assertEquals(r3PoolCap, { ok: false, reason: "pool_limit" });

      // ON DELETE RESTRICT refuses removing pool while any fork exists!
      assertThrows(() => store.remove("pool-legacy"));
      assertEquals(store.countForksForPool("pool-legacy"), 2);

      // markForkReady + UNIQUE(provider, external_ref) enforcement.
      const ready1 = store.markForkReady(
        "f-11111111",
        "ext-101",
        { workspace: "/work/1" },
        { provider: "fake-vm", ref: "ext-101" },
      );
      assertEquals(ready1?.state, "ready");
      assertEquals(ready1?.externalRef, "ext-101");

      assertThrows(() =>
        store.markForkReady(
          "f-22222222",
          "ext-101",
          { workspace: "/work/2" },
          { provider: "fake-vm", ref: "ext-101" },
        )
      );

      // renewForkTtl extends ready & creating rows forward, never shortens, and ignores non-active states.
      const beforeReadyExpiry = ready1!.ttlExpiresAt;
      assertEquals(
        store.renewForkTtl("f-11111111", beforeReadyExpiry - 100),
        false,
      );
      assertEquals(store.renewForkTtl("f-11111111", beforeReadyExpiry), false);
      assertEquals(store.renewForkTtl("f-11111111", Number.NaN), false);
      assertEquals(
        store.renewForkTtl("f-11111111", beforeReadyExpiry + 2500.4),
        true,
      );
      assertEquals(
        store.getFork("f-11111111")?.ttlExpiresAt,
        beforeReadyExpiry + 2500,
      );
      // Creating fork can also be renewed; unknown fork returns false.
      const creatingTargetExpiry = now + 20_000;
      assertEquals(
        store.renewForkTtl("f-22222222", creatingTargetExpiry),
        true,
      );
      assertEquals(
        store.getFork("f-22222222")?.ttlExpiresAt,
        creatingTargetExpiry,
      );
      assertEquals(
        store.renewForkTtl("f-99999999", creatingTargetExpiry),
        false,
      );

      // Stuck creating query sees f-22222222, expired query sees f-11111111 after clock advances.
      assertEquals(
        store.listStuckCreating(now + 10_000).map((f) => f.id),
        ["f-22222222"],
      );
      assertEquals(
        store.listExpiredForks(beforeReadyExpiry + 2500).map((f) => f.id),
        ["f-11111111"],
      );

      // Single-flight compareAndSetDestroying claims once and rejects concurrent claim.
      const claimed = store.compareAndSetDestroying("f-11111111");
      assertEquals(claimed?.state, "destroying");
      assertEquals(store.renewForkTtl("f-11111111", now + 999_999), false);
      assertEquals(store.compareAndSetDestroying("f-11111111"), undefined);
      assertEquals(
        store.listDestroyingForks().map((f) => f.id),
        ["f-11111111"],
      );
      // Crash-recovery retry succeeds with allowRetryDestroying.
      assertEquals(
        store.compareAndSetDestroying("f-11111111", {
          allowRetryDestroying: true,
        })?.state,
        "destroying",
      );

      // Deleting all fork rows allows pool removal.
      assertEquals(store.deleteForkRecord("f-11111111"), true);
      assertEquals(store.deleteForkRecord("f-22222222"), true);
      assertEquals(store.remove("pool-legacy"), true);

      // Reopen preserves installation ID.
      await db.close();
      db = new OtkDb(dir, [computeTargetsMigrations], { busyms: 5000 });
      assertEquals(new ComputeTargetsStore(db).installation(), installID);
    } finally {
      await db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
