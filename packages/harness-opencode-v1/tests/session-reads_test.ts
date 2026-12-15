// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import { Client } from "../client.ts";
import { sessionDirectory } from "../directory.ts";
import { mapIndex, mapSession } from "../map.ts";
import { sessionReads } from "../sessions.ts";

Deno.test("V1 contract reads preserve the native root scope and list authority", async function testRootList() {
  const raw = {
    id: "ses_root",
    title: "Root",
    directory: "/work",
    projectID: "project",
    time: { created: 1, updated: 2 },
  };
  const child = {
    ...raw,
    id: "ses_child",
    parentID: "ses_root",
    title: "Child",
  };
  const client = new Client(cfg().harness, function fetcher(request) {
    const url = new URL(String(request));
    assertEquals(url.pathname, "/session/ses_root/children");
    assertEquals(url.searchParams.get("directory"), "/work");
    return Promise.resolve(Response.json([child]));
  });
  const dir = sessionDirectory(function cached() {
    return raw.directory;
  }, function getNative() {
    return Promise.resolve(raw);
  });
  const id = "opcv1-ses_root" as SessionID;
  const signal = new AbortController().signal;
  const reads = sessionReads(client, dir, {
    session() {
      return Promise.resolve({
        ...mapSession(raw),
        revert: {
          boundaryID: "msg_1",
          messageIDs: ["msg_1"],
          files: [],
          prompt: {
            input: "Inspect source",
            time: 1,
            mode: "normal",
            parts: [
              { kind: "file", source: "path", path: "a.ts" },
              {
                kind: "file",
                source: "path",
                path: "b.ts",
                range: { start: 2 },
              },
              {
                kind: "file",
                source: "path",
                path: "c.ts",
                range: { start: 2, end: 3 },
              },
            ],
          },
        },
      });
    },
  }, function list(input, passedSignal) {
    assertEquals(passedSignal, signal);
    assertEquals(input, {
      directory: "/work",
      parentID: null,
      query: "Root",
      before: "previous",
      limit: 1,
    });
    return Promise.resolve({
      items: [mapIndex(raw)],
      older: "next",
      generation: "native-generation",
    });
  });
  const workspace = { kind: "directory", path: "/work" } as const;
  const call = { signal };
  const listed = await reads.list({
    workspace,
    rootsOnly: true,
    query: "Root",
    cursor: "previous",
    limit: 1,
  }, call);
  assertEquals(
    listed.items.map(function key(fact) {
      return fact.id;
    }),
    [id],
  );
  assertEquals([listed.cursor, listed.sourceGeneration], [
    "next",
    "native-generation",
  ]);
  const identity = await reads.identities({ ids: [id, id] }, call);
  assertEquals(identity.items.length, 1);
  assertEquals(identity.items[0].workspace, workspace);
  const { session } = await reads.get({ id }, call);
  assertEquals(session.revert?.boundaryID, "msg_1");
  assertEquals(session.revert?.prompt?.parts, [
    { kind: "file", source: "path", path: "a.ts" },
    { kind: "file", source: "path", path: "b.ts", from: 2 },
    { kind: "file", source: "path", path: "c.ts", range: { start: 2, end: 3 } },
  ]);
  const family = await reads.children({ id }, call);
  assertEquals(family.items[0].parentID, id);
});
