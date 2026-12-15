// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { Admission } from "@otk/contract";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { cfg } from "../../../tests/support/config.ts";
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { Client } from "../client.ts";
import { readLocalProjects } from "../local-projects.ts";
import { registration } from "../registration.ts";

test("V1 local project scopes publish only API-proven grouped population", async function testLocalProjectInventory() {
  const path = join(await tempDir("v1-local-projects-"), "opencode.db");
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT,
        project_id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
        time_archived INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
      INSERT INTO project VALUES ('p', '/root');
      INSERT INTO session VALUES ('one', NULL, '/root/subdir', 'p', 'One', 2, 3, NULL);
    `);
  } finally {
    db.close();
  }
  const settings = cfg();
  let reads = 0;
  let admitted = false;
  const admission: Admission = {
    acquire({ lane }) {
      assertEquals(lane, "background");
      assertEquals(admitted, false);
      admitted = true;
      return Promise.resolve({
        release() {
          assertEquals(admitted, true);
          admitted = false;
        },
      });
    },
  };
  let worktree = "/different-native-root";
  const client = new Client(settings.harness, function projectInventory(input) {
    assertEquals(admitted, false);
    reads++;
    assertEquals(new URL(String(input)).pathname, "/project");
    return Promise.resolve(Response.json([{
      id: "p",
      worktree,
      sandboxes: ["/sandbox"],
    }]));
  });
  const signal = new AbortController().signal;
  const observed: string[] = [];
  const options: Parameters<typeof readLocalProjects>[3] = {
    batch: 1,
    assertCurrent() {},
    yieldTurn() {
      assertEquals(admitted, false);
      return Promise.resolve();
    },
    publish(seeds) {
      assertEquals(admitted, false);
      observed.push(...seeds.map(({ directory }) => directory));
    },
  };
  function unexpected(error: unknown): never {
    throw error;
  }
  assertEquals(
    await readLocalProjects(
      client,
      path,
      signal,
      options,
      unexpected,
      admission,
    ),
    undefined,
  );
  assertEquals(observed, []);

  worktree = "/root";
  const scoped = await readLocalProjects(
    client,
    path,
    signal,
    { ...options, directory: "/sandbox" },
    unexpected,
    admission,
  );
  assertEquals(
    scoped?.projects.map((
      { directory, sessionCount, hasSessions, authority },
    ) => ({
      directory,
      sessionCount,
      hasSessions,
      authority,
    })),
    [{
      directory: "/sandbox",
      sessionCount: 0,
      hasSessions: false,
      authority: "current",
    }],
  );
  assertEquals(observed, ["/sandbox"]);
  assertEquals(reads, 2);

  const { contract } = hostedRegistration(
    registration(
      { ...settings, harness: { ...settings.harness, db: path } },
      client.fetcher,
    ),
    settings.messages,
  );
  try {
    const result = await contract.capabilities!["projects.native"]!.list!(
      {},
      { signal },
    );
    assertEquals(result.projects.map(({ id }) => id), ["p"]);
    assertEquals(
      result.directories.map(({ directory, sessions, owners }) => ({
        directory,
        sessions,
        owners,
      })),
      [
        { directory: "/root/subdir", sessions: 1, owners: ["p"] },
        { directory: "/root", sessions: 0, owners: ["p"] },
        { directory: "/sandbox", sessions: 0, owners: ["p"] },
      ],
    );
  } finally {
    await contract.stop({ intent: "detach" }, { signal });
  }

  await assertRejects(() =>
    readLocalProjects(
      client,
      path,
      signal,
      {
        ...options,
        async publish() {
          await Deno.rename(path, path + ".retired");
        },
      },
      unexpected,
      admission,
    )
  );
  assertEquals(admitted, false);
});
