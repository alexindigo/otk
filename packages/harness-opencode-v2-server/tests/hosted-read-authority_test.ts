// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import {
  bounded,
  resources,
  tempDir,
  test,
} from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { registration } from "../registration.ts";

const directory = "/repo";
const root = "ses_root", older = "ses_older", child = "ses_child";

function nativeSession(id: string, created: number, parentID?: string) {
  return {
    id,
    title: id,
    projectID: "project",
    location: { directory },
    time: { created, updated: created },
    parentID,
  };
}

function nativePage(data: readonly unknown[]) {
  return Response.json({ data, cursor: {} });
}

async function hostedRead(
  read: (url: URL) => Response | Promise<Response> | undefined,
) {
  const { harness, messages } = cfg();
  const encoder = new TextEncoder();
  let events!: ReadableStreamDefaultController<Uint8Array>;
  let connected = Promise.withResolvers<void>();
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, function respond(request) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/api/info":
        return Response.json({ version: "2.2.6", pid: 42 });
      case "/api/debug/location":
        return Response.json([]);
      case "/api/session/active":
        return Response.json({ data: {} });
      case "/api/shell":
        return Response.json({ data: [] });
      case "/api/event":
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              events = controller;
              controller.enqueue(encoder.encode(
                'data: {"type":"server.connected","data":{}}\n\n',
              ));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      default:
        return read(url) ?? new Response(null, { status: 404 });
    }
  });
  resources().defer("native read server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-hosted-read-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("hosted read adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content() {},
  });
  await bounded("native read stream connected", connected.promise);
  return {
    core,
    reconnect() {
      connected = Promise.withResolvers<void>();
      events.close();
      return bounded("native read stream reconnected", connected.promise);
    },
  };
}

test("hosted V2 requests roots before native list paging", async function hostedRoots() {
  const filters: (string | null)[] = [];
  const { core } = await hostedRead(function read(url) {
    if (url.pathname.endsWith("/message")) return nativePage([]);
    if (url.pathname !== "/api/session") return;
    if (url.searchParams.get("directory") !== directory) return nativePage([]);
    const filter = url.searchParams.get("parentID");
    filters.push(filter);
    const roots = [nativeSession(root, 2), nativeSession(older, 1)];
    return nativePage(
      filter === "null" ? roots : [
        nativeSession(child, 3, root),
        ...roots,
      ],
    );
  });
  const input = { directory, parentID: null, query: "ses", limit: 1 };
  const first = await core.listSessions(input);
  assertEquals(first.items.map(({ id }) => id), [`opcv2-${root}`]);
  assert(first.older);
  const before = first.older;
  const next = await core.listSessions({ ...input, before });
  assertEquals(next.items.map(({ id }) => id), [`opcv2-${older}`]);
  assertEquals(next.older, null);
  assertEquals(next.generation, first.generation);
  await assertRejects(() =>
    core.listSessions({ ...input, parentID: undefined, before })
  );
  assertEquals(filters, ["null", "null"]);
});

test("hosted V2 list generation and cursor change on a native reconnect without another host start", async function hostedListGeneration() {
  let fresh = false;
  const { core, reconnect } = await hostedRead(function read(url) {
    if (url.pathname.endsWith("/message")) return nativePage([]);
    if (url.pathname !== "/api/session") return;
    return nativePage(
      url.searchParams.get("directory") === directory
        ? [
          nativeSession(fresh ? "ses_fresh" : root, 2),
          nativeSession(older, 1),
        ]
        : [],
    );
  });
  const input = { directory, limit: 1 };
  const first = await core.listSessions(input);
  assertEquals(first.items.map(({ id }) => id), [`opcv2-${root}`]);
  assert(first.older);
  const before = first.older;
  fresh = true;
  await reconnect();
  const next = await core.listSessions(input);
  assertEquals(next.items.map(({ id }) => id), ["opcv2-ses_fresh"]);
  assert(next.generation !== first.generation);
  assert(next.older !== before);
  await assertRejects(() => core.listSessions({ ...input, before }));
});

test("hosted V2 cold validate-only snapshot reads revert metadata without fetching any message body", async function hostedMetadataSnapshot() {
  const path = `/api/session/${root}`;
  const requests: string[] = [];
  const { core } = await hostedRead(function read(url) {
    if (url.pathname === path) {
      requests.push(url.pathname);
      return Response.json({
        data: {
          ...nativeSession(root, 1),
          revert: { messageID: "msg_hidden" },
        },
      });
    }
    if (url.pathname.startsWith(`${path}/message`)) {
      requests.push(url.pathname);
      return nativePage([]);
    }
  });
  const snapshot = await core.snapshotMessages!(`opcv2-${root}`, {
    scope: { messageIDs: ["msg_hidden"], validate: true },
  });
  assertEquals(requests, [path]);
  assertEquals(snapshot.session.revert?.boundaryID, "msg_hidden");
  assertEquals(snapshot.session.revert?.prompt, undefined);
  assertEquals(snapshot.items, []);
  assertEquals(snapshot.revisions, { msg_hidden: 0 });
});
