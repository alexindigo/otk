// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  OtkDb,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { startApplication } from "../../../application.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { cfg, fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

test("D103 upgrades existing anchors once without changing other open marks", async () => {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const user = "local";
  const roots = ["tstv1-root", "tstv1-legacy-anchor", "tstv1-seen-root"];
  const alreadyOpen = "tstv1-open-root";
  const alreadyClosed = "tstv1-closed-root";
  const helper = "tstv1-open-helper";
  const unseenHelper = "tstv1-unopened-helper";
  const before = new OtkDb(config.state.path, [tasksMigrations, {
    ...seenMigrations,
    migrations: seenMigrations.migrations.slice(0, 6),
  }], config.storage);
  const anchors = [...roots, alreadyOpen, alreadyClosed];
  try {
    new Tasks(before).create(config.state.path, "Existing task", anchors);
    const seen = new Seen(before, () => 500);
    seen.setOpened(user, alreadyOpen, true);
    seen.setOpened(user, alreadyClosed, false);
    seen.setOpened(user, helper, true);
    seen.acknowledge(user, roots[2], 73);
    seen.acknowledge(user, unseenHelper, 37);
  } finally {
    await before.close();
  }

  const restart = async () => {
    const app = await startApplication(
      config,
      InstanceRegistry.standalone(stub()),
      config.state.path,
    );
    await app.stop();
  };
  const inspect = async (close?: string) => {
    const db = new OtkDb(
      config.state.path,
      [tasksMigrations, seenMigrations],
      config.storage,
    );
    try {
      assertEquals(new Tasks(db).list()[0].sessions, anchors);
      const seen = new Seen(db);
      if (close) {
        seen.setOpened(user, close, false);
        new Tasks(db).create(config.state.path, "Created later", ["tstv1-new"]);
      }
      return db.connection.prepare(
        "SELECT * FROM session_seen ORDER BY user,session",
      ).all();
    } finally {
      await db.close();
    }
  };

  await restart();
  const first = await inspect();
  const row = (id: string) => first.find((row) => row.session === id);
  assertEquals(roots.map((id) => row(id)?.opened), [1, 1, 1]);
  assertEquals(roots.map((id) => row(id)?.opened_at), [null, null, null]);
  assertEquals(row(roots[2])?.terminal, 73);
  assertEquals(row(alreadyOpen)?.opened_at, 500);
  assertEquals(row(alreadyClosed)?.opened, 0);
  assertEquals(row(helper)?.opened_at, 500);
  assertEquals(row(unseenHelper)?.opened, 0);
  assertEquals(row(unseenHelper)?.terminal, 37);
  await restart();
  assertEquals(await inspect(), first);

  const closed = await inspect(roots[0]);
  assertEquals(closed.find((row) => row.session === roots[0])?.opened, 0);
  await restart();
  assertEquals(await inspect(), closed);
});
