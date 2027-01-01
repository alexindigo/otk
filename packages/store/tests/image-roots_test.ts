// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  ALL_IMAGE_ROOTS_SCOPE_ID,
  type ImageRootGrantChange,
  imageRootGrantsMigrations,
  ImageRootGrantsStore,
  OtkDb,
  programsMigrations,
  ProgramStore,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("ImageRootGrantsStore persists all 4 scopes, deduplicates, notifies, and cleans up deleted programs", async () => {
  const dir = await fixture();
  const db = new OtkDb(dir, [programsMigrations, imageRootGrantsMigrations], {
    busyms: 5000,
  });
  let now = 1000;
  const grants = new ImageRootGrantsStore(db, () => ++now);
  const programs = new ProgramStore(db, undefined, undefined, grants);
  const changes: ImageRootGrantChange[] = [];
  const stop = grants.listen((change) => changes.push(change));
  try {
    const manualProg = programs.create("local", "Alpha");
    const autoProg = programs.ensureAuto("local", "acme");

    assertEquals(grants.grant("session", "ses_a", "/shots/s"), true);
    assertEquals(grants.grant("session", "ses_a", "/shots/s"), false);
    assertEquals(grants.grant("project", "/p/app", "/shots/p"), true);
    assertEquals(grants.grant("program", manualProg, "/shots/prog"), true);
    assertEquals(grants.grant("program", autoProg, "/shots/auto"), true);
    assertEquals(grants.grant("all", "ignored", "/shots/all"), true);

    assertEquals(changes, [
      { scope: "session", scopeID: "ses_a", path: "/shots/s" },
      { scope: "project", scopeID: "/p/app", path: "/shots/p" },
      { scope: "program", scopeID: manualProg, path: "/shots/prog" },
      { scope: "program", scopeID: autoProg, path: "/shots/auto" },
      { scope: "all", scopeID: ALL_IMAGE_ROOTS_SCOPE_ID, path: "/shots/all" },
    ]);

    assertEquals(
      grants.rootsFor({
        sessionID: "ses_a",
        projectRoot: "/p/app",
        programID: manualProg,
      }),
      ["/shots/all", "/shots/p", "/shots/prog", "/shots/s"],
    );
    assertEquals(
      grants.rootsFor({ sessionID: "ses_b", projectRoot: "/p/app" }),
      ["/shots/all", "/shots/p"],
    );
    assertEquals(
      grants.rootsFor({ sessionID: "ses_b", projectRoot: "/p/other" }),
      ["/shots/all"],
    );

    // Deduplication across scopes in rootsFor
    assertEquals(grants.grant("project", "/p/app", "/shots/all"), true);
    assertEquals(
      grants.rootsFor({ projectRoot: "/p/app" }),
      ["/shots/all", "/shots/p"],
    );

    // Revoking one grant notifies and removes only that row
    changes.length = 0;
    assertEquals(grants.revoke("project", "/p/app", "/shots/all"), true);
    assertEquals(grants.revoke("project", "/p/app", "/shots/all"), false);
    assertEquals(changes, [
      { scope: "project", scopeID: "/p/app", path: "/shots/all" },
    ]);

    // Deleting a manual program or dismissing an auto program cleans up its grants atomically
    changes.length = 0;
    programs.remove("local", manualProg);
    programs.dismiss("local", autoProg);
    assertEquals(changes, [
      { scope: "program", scopeID: manualProg, path: "/shots/prog" },
      { scope: "program", scopeID: autoProg, path: "/shots/auto" },
    ]);
    assertEquals(
      grants.rootsFor({ programID: manualProg }),
      ["/shots/all"],
    );
    assertEquals(
      grants.rootsFor({ programID: autoProg }),
      ["/shots/all"],
    );

    assertThrows(() => grants.grant("bad" as never, "x", "/tmp"));
  } finally {
    stop();
    await db.close();
  }

  // Persists across OtkDb reopen
  const reopened = new OtkDb(
    dir,
    [programsMigrations, imageRootGrantsMigrations],
    { busyms: 5000 },
  );
  try {
    const store = new ImageRootGrantsStore(reopened);
    assertEquals(
      store.list().map((r) => [r.scope, r.scopeID, r.path]),
      [
        ["all", "*", "/shots/all"],
        ["project", "/p/app", "/shots/p"],
        ["session", "ses_a", "/shots/s"],
      ],
    );
  } finally {
    await reopened.close();
  }
});
