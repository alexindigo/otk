// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import type { OpenCodeClient, V2Client } from "../client.ts";
import { readLocalProjects } from "../local-projects.ts";
import { V2ProjectSeeds } from "../project-seeds.ts";

Deno.test("mapped project reads acquire bounded permits and retain exact directory population", async function readProjectScope() {
  const root = await Deno.makeTempDir({ prefix: "project-scope-" });
  const path = `${root}/native.db`;
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT);
      INSERT INTO project VALUES ('repo', '/checkout');
      CREATE TABLE worktree(project_id TEXT, directory TEXT, strategy TEXT);
      CREATE TABLE session_v2(id TEXT, project_id TEXT, directory TEXT, parent_id TEXT,
        time_created INTEGER, time_updated INTEGER, path TEXT);
      INSERT INTO session_v2 VALUES ('one','repo','/checkout/nested',NULL,1,2,'nested');
      INSERT INTO session_v2 VALUES ('two','repo','/checkout/other',NULL,1,3,'other');
    `);
    const { signal } = new AbortController();
    const inventory = {
      project: {
        list: () =>
          Promise.resolve([{
            id: "repo",
            canonical: "/checkout",
            time: { created: 1, updated: 1, active: 1 },
            sandboxes: [],
          }]),
      },
    } as unknown as OpenCodeClient;
    const client = {
      signal,
      read: <T>(read: (api: OpenCodeClient) => Promise<T>) => read(inventory),
    } as unknown as V2Client;
    const lanes: string[] = [];
    let released = 0;
    const owner = new V2ProjectSeeds();
    const scope = "/checkout/nested";
    const read = () =>
      readLocalProjects(
        owner,
        client,
        "/native/opencode.db",
        {
          path: "/native/opencode.db",
          files: {
            local(input) {
              assertEquals(input.path, "/native/opencode.db");
              return Promise.resolve({ path });
            },
            shared() {
              throw new Error("Unexpected shared mapping");
            },
          },
          admission: {
            acquire(input) {
              lanes.push(input.lane);
              return Promise.resolve({
                release() {
                  released++;
                },
              });
            },
          },
        },
        signal,
        1,
        (error) => {
          throw error;
        },
        scope,
      );
    const populated = await read();
    assertEquals(
      populated.directories.map((
        { directory, sessions },
      ) => [directory, sessions]),
      [[scope, 1]],
    );
    writer.exec("DELETE FROM session_v2 WHERE id='one'");
    const empty = await read();
    assertEquals(
      empty.directories.map((
        { directory, sessions, populationUnknown },
      ) => [directory, sessions, populationUnknown]),
      [[scope, 0, undefined]],
    );
    assertEquals(lanes.length, released);
    assertEquals([...new Set(lanes)], ["background"]);
  } finally {
    writer.close();
    await Deno.remove(root, { recursive: true });
  }
});
