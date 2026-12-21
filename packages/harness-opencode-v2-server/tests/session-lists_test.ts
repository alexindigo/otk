// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { SessionID } from "@otk/contract";
import {
  sessionListFacts,
  sessionListScope,
  V2SessionLists,
} from "../session-lists.ts";
import { V2Client } from "../client.ts";
import type { NativeSession } from "../metadata.ts";
const raw = (id: string): NativeSession => ({
  id,
  projectID: "p",
  location: { directory: "/repo" },
  title: id,
  time: { created: 1, updated: 2, idle: id === "ses_first" ? 20 : 10 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
});

Deno.test("session list contract keeps root scope and cursor authority", function sessionListBoundary() {
  const child = "opcv2-ses_child" as SessionID;
  assertEquals(
    sessionListScope({
      workspace: { kind: "directory", path: "/repo" },
      rootsOnly: true,
      cursor: "older",
      query: "example",
      limit: 7,
    }),
    {
      directory: "/repo",
      parentID: null,
      before: "older",
      query: "example",
      limit: 7,
    },
  );
  assertEquals(sessionListScope({ parentID: child }).parentID, child);
  assertEquals(
    sessionListFacts({ items: [], older: "older", generation: "native" }),
    { items: [], cursor: "older", sourceGeneration: "native" },
  );
});

Deno.test("V2 in-flight session list re-reads after owner reset", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const owner = new AbortController();
  const input = { directory: "/repo", limit: 2 };
  let listCalls = 0, httpCalls = 0;
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    1000,
    owner.signal,
    async (request) => {
      const url = new URL(request instanceof Request ? request.url : request);
      httpCalls++;
      if (/^\/api\/session\/ses_(stale|fresh)\/message$/.test(url.pathname)) {
        return Response.json({ data: [], cursor: {} });
      }
      assertEquals(url.pathname, "/api/session");
      assertEquals(url.searchParams.get("directory"), input.directory);
      const call = ++listCalls;
      if (call === 1) {
        entered.resolve();
        await release.promise;
      } else {
        assertEquals(call, 2);
      }
      return Response.json({
        data: [raw(call === 1 ? "ses_stale" : "ses_fresh")],
        cursor: {},
      });
    },
  );
  const lists = new V2SessionLists();
  const pending = lists.read(input, client, undefined, owner.signal);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error(
          "List resolved without reaching the first HTTP request",
        );
      }),
    ]);
    lists.reset();
    release.resolve();

    const fresh = await pending;
    assertEquals(fresh.items.map((row) => row.id), ["opcv2-ses_fresh"]);
    assertEquals(listCalls, 2);
    const callsBeforeCacheHit = httpCalls;
    assertEquals(
      await lists.read(input, client, undefined, owner.signal),
      fresh,
    );
    assertEquals(httpCalls, callsBeforeCacheHit);
  } finally {
    release.resolve();
    owner.abort();
    await Promise.allSettled([pending]);
    await client.join();
  }
});

Deno.test("V2 list cursor binds scope, size, generation and mode; cursor API pages omit first-page filters", async () => {
  const requests: Record<string, unknown>[] = [], owner = new AbortController();
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    1000,
    owner.signal,
    (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/message")) {
        return Promise.resolve(Response.json({ data: [], cursor: {} }));
      }
      requests.push(Object.fromEntries(url.searchParams));
      return Promise.resolve(Response.json(
        url.searchParams.has("cursor")
          ? { data: [raw("ses_second")], cursor: {} }
          : { data: [raw("ses_first")], cursor: { next: "opaque-native" } },
      ));
    },
  );
  const lists = new V2SessionLists(),
    signal = owner.signal,
    input = { directory: "/repo", parentID: null, limit: 1 };
  const first = await lists.read(input, client, undefined, signal);
  const second = await lists.read(
    { ...input, before: first.older! },
    client,
    undefined,
    signal,
  );
  assertEquals(second.items[0].id, "opcv2-ses_second");
  assertEquals(second.older, null);
  assertEquals(requests, [
    {
      directory: "/repo",
      parentID: "null",
      limit: "200",
      order: "desc",
    },
    { cursor: "opaque-native", limit: "200" },
    {
      directory: "/repo",
      parentID: "null",
      limit: "200",
      order: "desc",
    },
    { cursor: "opaque-native", limit: "200" },
  ]);
  assertEquals(
    (await assertRejects(() =>
      lists.read(
        { ...input, limit: 2, before: first.older! },
        client,
        undefined,
        signal,
      ), OperationFailure)).outcome,
    "rejected",
  );
  lists.reset();
  assertEquals(
    (await assertRejects(
      () =>
        lists.read(
          { ...input, before: first.older! },
          client,
          undefined,
          signal,
        ),
      OperationFailure,
    )).outcome,
    "rejected",
  );
  await assertRejects(
    () => lists.read({ ...input, limit: 201 }, client, undefined, signal),
    OperationFailure,
  );
  assertEquals(requests.length, 4);
});
Deno.test("V2 list pages retire on cancellation and detect nonadvancing native cursors", async () => {
  const owner = new AbortController();
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:42" }, version: "2.2.6", pid: 42 },
    1000,
    owner.signal,
    (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/message")) {
        return Promise.resolve(Response.json({ data: [], cursor: {} }));
      }
      return Promise.resolve(
        Response.json({ data: [raw("ses_first")], cursor: { next: "same" } }),
      );
    },
  );
  const lists = new V2SessionLists(), input = { directory: "/repo", limit: 1 };
  await assertRejects(
    () =>
      lists.read(
        input,
        client,
        undefined,
        owner.signal,
      ),
    Error,
    "did not advance",
  );
  owner.abort(new DOMException("retired", "AbortError"));
  await assertRejects(
    () => lists.read(input, client, undefined, owner.signal),
    DOMException,
    "retired",
  );
});
