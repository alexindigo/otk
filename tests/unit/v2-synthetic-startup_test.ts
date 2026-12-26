// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { firstStartAdapterSettings } from "../../core/adapter-settings.ts";
import { hostAdapterKinds, usedAdapterKinds } from "../../main.ts";
import {
  browserOperationErrorLines,
  seedSyntheticUpgradeOtkDb,
} from "../support/v2-synthetic-startup.ts";
import { tempDir, test } from "../support/resources.ts";

test("seedSyntheticUpgradeOtkDb writes v3 tasks + host owners that migrate to v4 and auto-enable V2", async () => {
  const statePath = await tempDir("v2-synth-unit-");
  const directory = "/synthetic/alpha";
  const dbPath = seedSyntheticUpgradeOtkDb(statePath, {
    directory,
    tasks: [
      { id: "synth-task-a", name: "synth-task-a", sessionID: "sess-alpha-a" },
      { id: "synth-task-b", name: "synth-task-b", sessionID: "sess-alpha-b" },
    ],
    ownerSessionIDs: ["sess-alpha-a", "sess-alpha-b"],
    firstSeen: 1700000000000,
  });

  // Before OtkDb opens, tasks is at v3 and task_versions does not exist yet.
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const versions = raw.prepare(
      "SELECT version FROM otk_migrations WHERE feature='tasks' ORDER BY version",
    ).all().map((row) => Number(row.version));
    assertEquals(versions, [1, 2, 3]);
    assertEquals(
      raw.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='task_versions'",
      ).get(),
      undefined,
    );
  } finally {
    raw.close();
  }

  // Opening via OtkDb migrates tasks to v4 (task_versions) and preserves seeded rows.
  const store = new OtkDb(
    statePath,
    [tasksMigrations, sessionOwnersMigrations, adapterSettingsMigrations],
    { busyms: 5000, backgroundCheckpoint: false },
  );
  try {
    const tasks = new Tasks(store);
    assertEquals(tasks.taskVersion(directory), 1);
    assertEquals(
      tasks.list(directory).map((task) => ({
        id: task.id,
        name: task.name,
        sessions: task.sessions,
      })),
      [
        {
          id: "synth-task-a",
          name: "synth-task-a",
          sessions: ["sess-alpha-a"],
        },
        {
          id: "synth-task-b",
          name: "synth-task-b",
          sessions: ["sess-alpha-b"],
        },
      ],
    );
    tasks.rename("synth-task-a", "synth-task-a-renamed");
    assertEquals(tasks.taskVersion(directory), 2);

    const owners = new SessionOwners(store).instances();
    assertEquals(owners, new Set(["host"]));

    const settings = new AdapterSettingsStore(store);
    const saved = await firstStartAdapterSettings(
      settings,
      { override: false, enabled: [] },
      [hostAdapterKinds.first.kind, hostAdapterKinds.second.kind],
      () =>
        usedAdapterKinds(
          owners,
          new Set(),
          "auto",
          () => Promise.resolve(hostAdapterKinds.second.kind),
        ),
    );
    assertEquals(saved.get(hostAdapterKinds.second.kind), true);
    assertEquals(saved.get(hostAdapterKinds.first.kind), false);
  } finally {
    await store.close();
  }
});

test("browserOperationErrorLines isolates operation browser failure diagnostics", () => {
  assertEquals(
    browserOperationErrorLines([
      "OTK listening on http://127.0.0.1:1502\noperation browser:view.load id-1: boom\nnormal warn line",
      "  operation browser:session.read id-2: timeout\noperation signing.host id-3: ok",
    ]),
    [
      "operation browser:view.load id-1: boom",
      "operation browser:session.read id-2: timeout",
    ],
  );
  assertEquals(
    browserOperationErrorLines(["OTK listening on http://127.0.0.1:1502\n"]),
    [],
  );
});
