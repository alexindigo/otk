// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  StorageFailure,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { IndexStore } from "../../../core/index/store.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import type { SessionMetadata } from "@otk/protocol";
import { tempDir, test } from "../../support/resources.ts";
test("hydrated inbox observers perform zero SELECTs, preserve every finish edge and retain tombstone task membership", async () => {
  const db = new OtkDb(await tempDir("digest-projection-"), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  let clock = 1;
  const stores = {
    projects: new Projects(db, () => clock),
    tasks: new Tasks(db),
    seen: new Seen(db, () => clock),
    finishes: new Finishes(db, () => clock),
    templates: new ProjectTemplates(db),
  };
  stores.projects.add("alice", "/p");
  stores.projects.inactive("alice", "/p", true);
  const task = stores.tasks.create("/p", "Retained", ["tstv1-one"]);
  const index = new IndexStore(),
    feature = new InboxFeature(
      stores,
      index,
      "alice",
      () => Promise.resolve([]),
    );
  const entry: SessionMetadata = {
    id: "tstv1-one",
    directory: "/p",
    projectID: "p",
    title: "One",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const prepare = db.connection.prepare.bind(db.connection);
  let reads = 0;
  db.connection.prepare = (sql) => {
    if (/^\s*SELECT\b/i.test(sql)) reads++;
    return prepare(sql);
  };
  try {
    index.upsertMetadata(entry);
    assertEquals(reads, 0);
    index.upsertMetadata({
      ...entry,
      status: "busy",
      activity: { work: { keys: ["run-1"], fresh: true } },
    });
    clock = 3;
    index.upsertMetadata({ ...entry, activity: { terminal: 3 } });
    clock = 4;
    index.upsertMetadata({
      ...entry,
      status: "busy",
      activity: { work: { keys: ["run-2"], fresh: true } },
    });
    index.upsertMetadata({ ...entry, activity: { terminal: 4 } });
    index.applyDigest({
      id: entry.id,
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 5, how: "provider" },
    });
    index.upsertMetadata(entry);
    assertEquals(reads, 0);
    assertEquals(stores.finishes.tokens()[entry.id], 4);
    assertEquals(stores.tasks.get(task.id).sessions, [entry.id]);
    assertEquals(stores.projects.find("alice", "/p")?.inactive, false);
  } finally {
    feature.close();
    await db.close();
  }
});

test("catalog finish admission commits once before synchronous row observers", async () => {
  const db = new OtkDb(await tempDir("catalog-finishes-"), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const row = (id: string): SessionMetadata => ({
    id,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const one = row("tstv1-one"),
    two = row("tstv1-two"),
    deleted = row("tstv1-deleted");
  const index = new IndexStore();
  index.resetMetadata([one, two, deleted]);
  index.applyDigest({
    id: deleted.id,
    revision: 1,
    summary: { state: "ready", revision: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: { at: 5, how: "provider" },
  });
  const rows: unknown[] = [], notifications: [string, number][] = [];
  let reentered = false, commits = 0, fail = false;
  // Register before Inbox: admission must not depend on row listener order.
  const stopRows = index.observe((entry, previous, delta) => {
    if (delta) return;
    rows.push([
      entry.id,
      entry.activity?.terminal,
      previous?.activity?.terminal,
      !!entry.deleted,
      entry.digest.revision,
      commits,
      stores.finishes.tokens(),
      [...notifications],
    ]);
    if (entry.id === one.id && !reentered) {
      reentered = true;
      // Future rows are not yet installed and must preserve keyed mutations.
      assertEquals(index.snapshotEntry(two.id)?.activity, undefined);
      index.applyDigest({
        id: two.id,
        revision: 2,
        summary: { state: "ready", revision: 2 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      });
    }
  });
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const stopFinishes = stores.finishes.listen(({ session, time }) => {
    notifications.push([session, time]);
  });
  const exec = db.connection.exec;
  db.connection.exec = (sql) => {
    if (fail && sql === "BEGIN IMMEDIATE") {
      throw new StorageFailure("full", "test", "BEGIN", undefined);
    }
    exec(sql);
    if (sql === "COMMIT") commits++;
  };
  try {
    const packet = [
      { ...one, activity: { terminal: 13 } },
      { ...two, activity: { terminal: 12 } },
      { ...one, activity: { terminal: 11 } },
      { ...deleted, activity: { terminal: 15 } },
    ];
    index.resetMetadata(packet);

    assertEquals(commits, 1);
    const tokens = { [one.id]: 13, [two.id]: 12 };
    const finished = [[one.id, 13], [two.id, 12]];
    assertEquals(stores.finishes.tokens(), tokens);
    assertEquals(notifications, finished);
    assertEquals(rows, [
      [one.id, 13, undefined, false, 0, 1, tokens, finished],
      [two.id, 12, undefined, false, 2, 1, tokens, finished],
      [one.id, 11, 13, false, 0, 1, tokens, finished],
      [deleted.id, 15, undefined, true, 1, 1, tokens, finished],
    ]);

    index.resetMetadata(packet);
    assertEquals(commits, 1);
    assertEquals(notifications, finished);
    index.upsertMetadata({ ...one, activity: { terminal: 16 } });
    assertEquals(commits, 2);
    const beforeFailure = { ...tokens, [one.id]: 16 };
    assertEquals(stores.finishes.tokens(), beforeFailure);

    // Failed admission leaves no phantom tokens and the original observer
    // failure leaves the installed row available to storage recovery.
    fail = true;
    assertThrows(
      () => index.resetMetadata([{ ...one, activity: { terminal: 17 } }]),
      StorageFailure,
    );
    assertEquals(index.snapshotEntry(one.id)?.activity?.terminal, 17);
    assertEquals(stores.finishes.tokens(), beforeFailure);
    fail = false;
    db.probe();
    const afterProbe = commits;
    index.resetMetadata(index.snapshotEntries());
    assertEquals(stores.finishes.tokens(), { ...tokens, [one.id]: 17 });
    assertEquals(commits, afterProbe + 1);
  } finally {
    db.connection.exec = exec;
    stopFinishes();
    stopRows();
    feature.close();
    await db.close();
  }
});
