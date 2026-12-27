// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  containerDrainsMigrations,
  ContainerDrainsStore,
  type ContainerDrainWitness,
  HeldTranscripts,
  heldTranscriptsMigrations,
  OtkDb,
  type PermissionChange,
  permissionMigrations,
  PermissionStore,
  SessionDirectory,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

const allMigrations = [
  containerDrainsMigrations,
  sessionOwnersMigrations,
  heldTranscriptsMigrations,
  permissionMigrations,
];

test("container drain pending migration preserves stored sessions and resets only failed active rows", async () => {
  const dir = await fixture();
  const legacy = {
    ...containerDrainsMigrations,
    migrations: containerDrainsMigrations.migrations.filter(({ version }) =>
      version === 1
    ),
  };
  const previous = new OtkDb(dir, [legacy], { busyms: 5000 });
  const witness = {
    messageCount: 2,
    lastMessageID: "message",
    timeUpdated: 500,
    childIDs: ["child"],
  };
  let before;
  try {
    const store = new ContainerDrainsStore(previous, () => 1_000);
    store.createStarting({
      id: "active",
      sourceInstance: "source",
      targetInstance: "target",
      scopeKind: "program",
      scopeID: "work",
    });
    store.activate("active");
    store.setSessionState("active", "blocked", "blocked", { attempts: 1 });
    store.setSessionState("active", "failed", "failed", {
      attempts: 3,
      reason: "old failure",
    });
    store.setSessionState("active", "imported", "imported", { witness });
    store.setSessionState("active", "transferred", "transferred", { witness });
    before = store.sessionStates("active");
  } finally {
    await previous.close();
  }

  const upgraded = new OtkDb(dir, [containerDrainsMigrations], {
    busyms: 5000,
  });
  try {
    const store = new ContainerDrainsStore(upgraded, () => 2_000);
    assertEquals(store.sessionStates("active"), before);
    store.resetFailedSessions("active");
    assertEquals(
      store.sessionStates("active"),
      before.map((row) =>
        row.state === "failed"
          ? {
            ...row,
            state: "pending",
            attempts: 0,
            reason: null,
            updated: 2_000,
          }
          : row
      ),
    );
  } finally {
    await upgraded.close();
  }
});

test("container drains lifecycle supports nullable starting target, activation, settlement and reopen", async () => {
  const dir = await fixture();
  let clock = 1_000;
  const db = new OtkDb(dir, [containerDrainsMigrations], { busyms: 5000 });
  try {
    const store = new ContainerDrainsStore(db, () => ++clock);

    const starting = store.createStarting({
      id: "drain-1",
      sourceInstance: "inst-gen1",
      scopeKind: "program",
      scopeID: "prog-1",
    });
    assertEquals(starting, {
      id: "drain-1",
      sourceInstance: "inst-gen1",
      targetInstance: null,
      scopeKind: "program",
      scopeID: "prog-1",
      state: "starting",
      created: 1_001,
      updated: 1_001,
      error: null,
    });
    assertEquals(store.get("drain-1"), starting);
    assertEquals(store.get("missing"), undefined);
    assertEquals(store.activeForInstance("inst-gen1"), starting);
    assertEquals(store.listIncomplete(), [starting]);

    // Activation requires a target instance first.
    assertThrows(
      () => store.activate("drain-1"),
      Error,
      "requires a target instance",
    );
    assertThrows(
      () => store.complete("drain-1"),
      Error,
      "only complete from active",
    );
    assertThrows(
      () => store.setTarget("drain-1", "inst-gen1"),
      TypeError,
      "must differ",
    );

    const targeted = store.setTarget("drain-1", "inst-gen2");
    assertEquals(targeted.targetInstance, "inst-gen2");
    assertEquals(targeted.state, "starting");
    assertEquals(targeted.updated, 1_002);
    assertEquals(store.activeForInstance("inst-gen2"), targeted);

    const active = store.activate("drain-1");
    assertEquals(active.state, "active");
    assertEquals(active.updated, 1_003);
    assertEquals(store.activeForInstance("inst-gen1"), active);
    assertEquals(store.activeForInstance("inst-gen2"), active);
    assertEquals(store.listIncomplete(), [active]);

    // Target cannot change after activation.
    assertThrows(
      () => store.setTarget("drain-1", "inst-gen3"),
      Error,
      "only be set while starting",
    );
    assertThrows(
      () => store.activate("drain-1"),
      Error,
      "only activate from starting",
    );

    const completed = store.complete("drain-1");
    assertEquals(completed.state, "completed");
    assertEquals(completed.updated, 1_004);
    assertEquals(store.activeForInstance("inst-gen1"), undefined);
    assertEquals(store.activeForInstance("inst-gen2"), undefined);
    assertEquals(store.listIncomplete(), []);
    assertThrows(() => store.cancel("drain-1"), Error, "already settled");
    assertThrows(() => store.fail("drain-1", "late"), Error, "already settled");

    // Cancel and fail from starting / active.
    const toCancel = store.createStarting({
      sourceInstance: "inst-gen2",
      scopeKind: "project",
      scopeID: "proj-1",
    });
    const cancelled = store.cancel(toCancel.id);
    assertEquals(cancelled.state, "cancelled");
    assertEquals(store.activeForInstance("inst-gen2"), undefined);

    const toFail = store.createStarting({
      sourceInstance: "inst-gen2",
      targetInstance: "inst-gen3",
      scopeKind: "other",
      scopeID: "legacy",
    });
    const failed = store.fail(
      toFail.id,
      "target container failed health check",
    );
    assertEquals(failed.state, "failed");
    assertEquals(failed.error, "target container failed health check");
    assertEquals(store.listIncomplete(), []);

    // Leave one incomplete drain for reopen check.
    const live = store.createStarting({
      id: "drain-reopen",
      sourceInstance: "inst-gen3",
      targetInstance: "inst-gen4",
      scopeKind: "program",
      scopeID: "prog-1",
    });
    store.activate(live.id);
  } finally {
    await db.close();
  }

  const reopened = new OtkDb(dir, [containerDrainsMigrations], {
    busyms: 5000,
  });
  try {
    const store = new ContainerDrainsStore(reopened);
    assertEquals(store.get("drain-1")?.state, "completed");
    assertEquals(store.listIncomplete().map((d) => d.id), ["drain-reopen"]);
    assertEquals(store.activeForInstance("inst-gen4")?.id, "drain-reopen");
  } finally {
    await reopened.close();
  }
});

test("partial unique indexes enforce one live drain per source and per non-null target", async () => {
  const db = new OtkDb(await fixture(), [containerDrainsMigrations], {
    busyms: 5000,
  });
  try {
    let clock = 10;
    const store = new ContainerDrainsStore(db, () => ++clock);

    // Two concurrent starting drains with NULL targets on distinct sources are allowed.
    const a = store.createStarting({
      sourceInstance: "src-a",
      scopeKind: "program",
      scopeID: "prog-a",
    });
    const b = store.createStarting({
      sourceInstance: "src-b",
      scopeKind: "program",
      scopeID: "prog-b",
    });
    assertEquals(store.listIncomplete().map((d) => d.id), [a.id, b.id]);

    // Duplicate live source is rejected while starting and while active.
    assertThrows(() =>
      store.createStarting({
        sourceInstance: "src-a",
        scopeKind: "program",
        scopeID: "prog-a",
      })
    );

    store.setTarget(a.id, "dst-shared");
    // Duplicate live target via setTarget and createStarting is rejected.
    assertThrows(() => store.setTarget(b.id, "dst-shared"));
    assertThrows(() =>
      store.createStarting({
        sourceInstance: "src-c",
        targetInstance: "dst-shared",
        scopeKind: "program",
        scopeID: "prog-c",
      })
    );

    store.activate(a.id);
    assertThrows(() =>
      store.createStarting({
        sourceInstance: "src-a",
        targetInstance: "dst-other",
        scopeKind: "program",
        scopeID: "prog-a",
      })
    );
    assertThrows(() => store.setTarget(b.id, "dst-shared"));

    // Settling releases both partial unique index slots.
    store.cancel(a.id);
    const restarted = store.createStarting({
      sourceInstance: "src-a",
      targetInstance: "dst-shared",
      scopeKind: "program",
      scopeID: "prog-a",
    });
    assertEquals(restarted.state, "starting");
    assertEquals(restarted.targetInstance, "dst-shared");
  } finally {
    await db.close();
  }
});

test("container drain session states persist witnesses, attempts, reasons and batch updates", async () => {
  const db = new OtkDb(await fixture(), [containerDrainsMigrations], {
    busyms: 5000,
  });
  try {
    let clock = 100;
    const store = new ContainerDrainsStore(db, () => ++clock);
    const drain = store.createStarting({
      id: "drain-sess",
      sourceInstance: "src-1",
      targetInstance: "dst-1",
      scopeKind: "program",
      scopeID: "prog-1",
    });
    store.activate(drain.id);

    const blocked = store.setSessionState(drain.id, "ses-1", "blocked", {
      reason: "Missing model on target",
    });
    assertEquals(blocked, {
      drainID: drain.id,
      sessionID: "ses-1",
      state: "blocked",
      witness: null,
      attempts: 0,
      reason: "Missing model on target",
      updated: 103,
    });

    const parentWitness: ContainerDrainWitness = {
      messageCount: 12,
      lastMessageID: "msg-12",
      timeUpdated: 9_000,
      childIDs: ["ses-child"],
    };
    const childWitness: ContainerDrainWitness = {
      messageCount: 0,
      lastMessageID: null,
      timeUpdated: 9_001,
      childIDs: [],
    };
    const witnesses = new Map<string, ContainerDrainWitness>([
      ["ses-1", parentWitness],
      ["ses-child", childWitness],
    ]);

    const imported = store.setSessionStates(
      drain.id,
      ["ses-1", "ses-child"],
      "imported",
      { witness: witnesses, attempts: 1 },
    );
    assertEquals(imported.length, 2);
    assertEquals(imported[0].witness, parentWitness);
    assertEquals(imported[0].attempts, 1);
    assertEquals(imported[0].reason, null);
    assertEquals(imported[1].witness, childWitness);

    // Omitting witness and attempts preserves them while updating state.
    const transferred = store.setSessionStates(
      drain.id,
      ["ses-1", "ses-child"],
      "transferred",
    );
    assertEquals(transferred[0].witness, parentWitness);
    assertEquals(transferred[0].attempts, 1);
    assertEquals(transferred[0].state, "transferred");
    assertEquals(transferred[1].witness, childWitness);
    assertEquals(transferred[1].state, "transferred");

    // Explicit witness: null clears stored witness; failed records reason & attempts.
    const failed = store.setSessionState(drain.id, "ses-2", "failed", {
      witness: null,
      attempts: 3,
      reason: "conflict-message",
    });
    assertEquals(failed.attempts, 3);
    assertEquals(failed.reason, "conflict-message");
    assertEquals(failed.witness, null);

    assertEquals(
      store.sessionStates(drain.id).map((row) => [row.sessionID, row.state]),
      [
        ["ses-1", "transferred"],
        ["ses-2", "failed"],
        ["ses-child", "transferred"],
      ],
    );
    assertEquals(store.setSessionStates(drain.id, [], "transferred"), []);

    // Cascade delete removes child session rows.
    db.write(() => {
      db.connection.prepare("DELETE FROM container_drains WHERE id = ?").run(
        drain.id,
      );
    });
    assertEquals(store.sessionStates(drain.id), []);
  } finally {
    await db.close();
  }
});

test("SessionOwners listByInstance and strict CAS transfer roll back atomically on mismatch", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  try {
    const owners = new SessionOwners(db);
    owners.claim("inst-a", ["ses-2"], 20);
    owners.claim("inst-a", ["ses-1"], 10);
    owners.claim("inst-a", ["ses-3"], 20);
    owners.claim("inst-other", ["ses-other"], 5);
    owners.recordPlacement("ses-1", "inst-a", {
      kind: "container-default",
      source: "prog-1",
    });

    assertEquals(owners.listByInstance("inst-a"), ["ses-1", "ses-2", "ses-3"]);
    assertEquals(owners.listByInstance("inst-other"), ["ses-other"]);
    assertEquals(owners.listByInstance("inst-empty"), []);

    // Mismatch on an unowned session or a session owned by another instance rolls back all.
    assertThrows(
      () =>
        owners.transfer(["ses-1", "ses-other", "ses-2"], "inst-a", "inst-b"),
      Error,
      "mismatch",
    );
    assertThrows(
      () => owners.transfer(["ses-1", "ses-unowned"], "inst-a", "inst-b"),
      Error,
      "unowned",
    );
    assertThrows(
      () => owners.transfer(["ses-1"], "inst-a", "inst-a"),
      TypeError,
      "must differ",
    );
    assertEquals(owners.listByInstance("inst-a"), ["ses-1", "ses-2", "ses-3"]);
    assertEquals(owners.listByInstance("inst-b"), []);

    // Empty set is a no-op; duplicate IDs transfer once and preserve placement.
    assertEquals(owners.transfer([], "inst-a", "inst-b"), 0);
    assertEquals(
      owners.transfer(["ses-1", "ses-2", "ses-1"], "inst-a", "inst-b"),
      2,
    );
    assertEquals(owners.listByInstance("inst-a"), ["ses-3"]);
    assertEquals(owners.listByInstance("inst-b"), ["ses-1", "ses-2"]);
    assertEquals(owners.get("ses-1"), "inst-b");
    assertEquals(owners.placement("ses-1"), {
      kind: "container-default",
      source: "prog-1",
    });
  } finally {
    await db.close();
  }
});

test("SessionDirectory bumpGeneration handles absent/present rows, updates missing cache after commit and isDeletedOrMissing reports verdicts", async () => {
  const db = new OtkDb(await fixture(), [heldTranscriptsMigrations], {
    busyms: 5000,
  });
  try {
    const directory = new SessionDirectory(db);
    const kAbsent = { instanceID: "inst-a", sessionID: "ses-absent" };
    const kLive = { instanceID: "inst-a", sessionID: "ses-live" };
    const kMissing = { instanceID: "inst-a", sessionID: "ses-missing" };
    const kDeleted = { instanceID: "inst-a", sessionID: "ses-deleted" };

    // Initial verdicts.
    assertEquals(directory.isDeletedOrMissing(kAbsent), false);
    directory.missing(kMissing);
    assertEquals(directory.isDeletedOrMissing(kMissing), true);
    assertEquals(directory.isMissing("ses-missing"), true);

    directory.accept(kDeleted, true);
    assertEquals(directory.isDeletedOrMissing(kDeleted), true);

    // Prepare a present live row at generation 2.
    directory.missing(kLive);
    directory.found(kLive);
    assertEquals(directory.verdict(kLive), { state: "live", generation: 2 });
    assertEquals(directory.isDeletedOrMissing(kLive), false);

    // Rolled-back bumpGeneration must NOT mutate DB or in-memory missing cache.
    assertThrows(() =>
      db.write((tx) => {
        directory.bumpGeneration(
          ["ses-absent", "ses-live", "ses-missing"],
          "inst-a",
          tx,
        );
        throw new Error("rollback");
      })
    );
    assertEquals(directory.verdict(kAbsent), { state: "live", generation: 0 });
    assertEquals(directory.verdict(kLive), { state: "live", generation: 2 });
    assertEquals(directory.verdict(kMissing), {
      state: "missing",
      generation: 1,
    });
    assertEquals(directory.isMissing("ses-missing"), true);

    // Committed bumpGeneration inserts 1 when absent, increments when present,
    // clears missing + cache after commit, and keeps accepted deletions deleted.
    directory.bumpGeneration(
      ["ses-absent", "ses-live", "ses-missing", "ses-deleted"],
      "inst-a",
    );
    assertEquals(directory.verdict(kAbsent), { state: "live", generation: 1 });
    assertEquals(directory.verdict(kLive), { state: "live", generation: 3 });
    assertEquals(directory.verdict(kMissing), { state: "live", generation: 2 });
    assertEquals(directory.isMissing("ses-missing"), false);
    assertEquals(directory.isDeletedOrMissing(kMissing), false);
    assertEquals(directory.verdict(kDeleted), {
      state: "deleted",
      generation: 2,
    });
    assertEquals(directory.isDeletedOrMissing(kDeleted), true);

    // Previously captured generation 0 on absent row is now fenced.
    assertEquals(directory.current(kAbsent, 0), false);
    assertEquals(directory.current(kAbsent, 1), true);
  } finally {
    await db.close();
  }
});

test("HeldTranscripts deleteSessions purges only targeted source rows without marking deleted", async () => {
  const db = new OtkDb(await fixture(), [heldTranscriptsMigrations], {
    busyms: 5000,
  });
  try {
    const held = new HeldTranscripts(db);
    const entry = (id: string) => ({
      id,
      body: JSON.stringify({ id }),
      inProgress: false,
    });
    held.replace(
      { instanceID: "inst-a", sessionID: "ses-1" },
      [entry("m1")],
      5,
    );
    held.replace(
      { instanceID: "inst-a", sessionID: "ses-2" },
      [entry("m2")],
      5,
    );
    held.replace(
      { instanceID: "inst-a", sessionID: "ses-keep" },
      [entry("m3")],
      5,
    );
    held.replace(
      { instanceID: "inst-b", sessionID: "ses-1" },
      [entry("m4")],
      5,
    );

    const captured = held.generation({
      instanceID: "inst-a",
      sessionID: "ses-1",
    })!;
    assertEquals(captured, 0);

    // Rollback preserves rows.
    assertThrows(() =>
      db.write((tx) => {
        held.deleteSessions(["ses-1", "ses-2"], "inst-a", tx);
        throw new Error("rollback");
      })
    );
    assertEquals(
      held.read({ instanceID: "inst-a", sessionID: "ses-1" }).length,
      1,
    );

    // Commit drops targeted source rows and leaves sibling sessions & target instance intact.
    db.write((tx) => {
      held.directory.bumpGeneration(["ses-1", "ses-2"], "inst-a", tx);
      assertEquals(held.deleteSessions(["ses-1", "ses-2"], "inst-a", tx), 2);
    });
    assertEquals(held.read({ instanceID: "inst-a", sessionID: "ses-1" }), []);
    assertEquals(held.read({ instanceID: "inst-a", sessionID: "ses-2" }), []);
    assertEquals(
      held.read({ instanceID: "inst-a", sessionID: "ses-keep" }).map((r) =>
        r.id
      ),
      ["m3"],
    );
    assertEquals(
      held.read({ instanceID: "inst-b", sessionID: "ses-1" }).map((r) => r.id),
      ["m4"],
    );
    // Directory verdict remains live (not deleted), while stale generation 0 is fenced.
    assertEquals(
      held.directory.verdict({ instanceID: "inst-a", sessionID: "ses-1" }),
      { state: "live", generation: 1 },
    );
    held.replace(
      { instanceID: "inst-a", sessionID: "ses-1" },
      [entry("stale")],
      5,
      captured,
    );
    assertEquals(held.read({ instanceID: "inst-a", sessionID: "ses-1" }), []);
  } finally {
    await db.close();
  }
});

test("PermissionStore copyInstanceProjects copies policies, fires MetadataChanges notifications and respects rollback", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  try {
    const permissions = new PermissionStore(db);
    permissions.setProject("inst-a", "proj-allow", true);
    permissions.setProject("inst-a", "proj-ask", false);
    permissions.setProject("inst-a", "proj-existing", true);
    permissions.setProject("inst-b", "proj-existing", false);

    const events: PermissionChange[] = [];
    permissions.listen((change) => events.push(change));

    // Rolled-back copy writes nothing and fires no notifications.
    assertThrows(() =>
      db.write((tx) => {
        permissions.copyInstanceProjects("inst-a", "inst-b", tx);
        assertEquals(events, []);
        throw new Error("rollback");
      })
    );
    assertEquals(events, []);
    assertEquals(permissions.policies().project.get("inst-b")?.size, 1);

    // Committed copy fills missing rows, preserves existing target override, and notifies live listeners.
    const copied = permissions.copyInstanceProjects("inst-a", "inst-b");
    assertEquals(copied, 2);
    assertEquals(permissions.copyInstanceProjects("inst-a", "inst-a"), 0);
    assertEquals(permissions.copyInstanceProjects("inst-a", "inst-b"), 0);

    const targetPolicies = permissions.policies().project.get("inst-b")!;
    assertEquals(targetPolicies.get("proj-allow"), true);
    assertEquals(targetPolicies.get("proj-ask"), false);
    assertEquals(targetPolicies.get("proj-existing"), false);

    assertEquals(events, [
      {
        kind: "policy",
        scope: "project",
        instance: "inst-b",
        id: "proj-allow",
        enabled: true,
      },
      {
        kind: "policy",
        scope: "project",
        instance: "inst-b",
        id: "proj-ask",
        enabled: false,
      },
    ]);
  } finally {
    await db.close();
  }
});

test("atomic handoff transaction commits or rolls back owners, directory, held transcripts and drain state together", async () => {
  const db = new OtkDb(await fixture(), allMigrations, { busyms: 5000 });
  try {
    let clock = 500;
    const drains = new ContainerDrainsStore(db, () => ++clock);
    const owners = new SessionOwners(db);
    const directory = new SessionDirectory(db);
    const held = new HeldTranscripts(db, directory);

    const drain = drains.createStarting({
      id: "drain-atomic",
      sourceInstance: "inst-old",
      targetInstance: "inst-new",
      scopeKind: "program",
      scopeID: "prog-1",
    });
    drains.activate(drain.id);

    owners.claim("inst-old", ["root", "child"], 10);
    owners.claim("inst-other", ["stolen"], 11);
    held.replace(
      { instanceID: "inst-old", sessionID: "root" },
      [{ id: "m1", body: "{}", inProgress: false }],
      10,
    );
    directory.missing({ instanceID: "inst-old", sessionID: "child" });

    const witness: ContainerDrainWitness = {
      messageCount: 1,
      lastMessageID: "m1",
      timeUpdated: 100,
      childIDs: ["child"],
    };

    // Failing CAS rolls back directory bump, held delete, and drain session state.
    assertThrows(() =>
      db.write((tx) => {
        directory.bumpGeneration(["root", "child"], "inst-old", tx);
        held.deleteSessions(["root", "child"], "inst-old", tx);
        drains.setSessionStates(
          drain.id,
          ["root", "child"],
          "transferred",
          { witness },
          tx,
        );
        owners.transfer(["root", "stolen"], "inst-old", "inst-new", tx);
      })
    );
    assertEquals(owners.listByInstance("inst-old"), ["child", "root"]);
    assertEquals(owners.listByInstance("inst-new"), []);
    assertEquals(
      held.read({ instanceID: "inst-old", sessionID: "root" }).length,
      1,
    );
    assertEquals(directory.isMissing("child"), true);
    assertEquals(drains.sessionStates(drain.id), []);

    // Valid CAS commits every store atomically.
    db.write((tx) => {
      owners.transfer(["root", "child"], "inst-old", "inst-new", tx);
      directory.bumpGeneration(["root", "child"], "inst-old", tx);
      held.deleteSessions(["root", "child"], "inst-old", tx);
      drains.setSessionStates(
        drain.id,
        ["root", "child"],
        "transferred",
        { witness },
        tx,
      );
    });
    assertEquals(owners.listByInstance("inst-old"), []);
    assertEquals(owners.listByInstance("inst-new"), ["child", "root"]);
    assertEquals(held.read({ instanceID: "inst-old", sessionID: "root" }), []);
    assertEquals(
      directory.verdict({ instanceID: "inst-old", sessionID: "root" }),
      { state: "live", generation: 1 },
    );
    assertEquals(
      directory.verdict({ instanceID: "inst-old", sessionID: "child" }),
      { state: "live", generation: 2 },
    );
    assertEquals(directory.isMissing("child"), false);
    assertEquals(
      drains.sessionStates(drain.id).map((s) => [s.sessionID, s.state]),
      [
        ["child", "transferred"],
        ["root", "transferred"],
      ],
    );
  } finally {
    await db.close();
  }
});

test("listPendingImportSessions retains uncleaned imports of cancelled drains across reopen", async () => {
  const dir = await fixture();
  let clock = 800;
  const db = new OtkDb(dir, [containerDrainsMigrations], { busyms: 5000 });
  try {
    const drains = new ContainerDrainsStore(db, () => ++clock);
    const drain = drains.createStarting({
      id: "drain-cancel-persist",
      sourceInstance: "inst-old",
      targetInstance: "inst-new",
      scopeKind: "program",
      scopeID: "prog-1",
    });
    drains.activate(drain.id);
    drains.setSessionState(drain.id, "ses-unremoved", "imported");
    drains.cancel(drain.id);
  } finally {
    await db.close();
  }

  const reopened = new OtkDb(dir, [containerDrainsMigrations], {
    busyms: 5000,
  });
  try {
    const drains = new ContainerDrainsStore(reopened);
    assertEquals(drains.listPendingImportSessions(), [{
      targetInstance: "inst-new",
      sessionID: "ses-unremoved",
    }]);
    assertEquals(drains.listPendingImportCleanups(), [{
      drainID: "drain-cancel-persist",
      targetInstance: "inst-new",
      sessionID: "ses-unremoved",
    }]);
    assertEquals(
      drains.clearImportedSession("drain-cancel-persist", "ses-unremoved"),
      true,
    );
    assertEquals(
      drains.clearImportedSession("drain-cancel-persist", "ses-unremoved"),
      false,
    );
    assertEquals(drains.listPendingImportSessions(), []);
    assertEquals(drains.listPendingImportCleanups(), []);
  } finally {
    await reopened.close();
  }
});
