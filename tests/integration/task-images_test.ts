// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Capabilities, Harness } from "@otk/harness";
import { discoverV2, serviceHeaders } from "@otk/harness-opencode-v2-server";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import { InstanceRegistry } from "../../core/instances.ts";
import { OwnershipMap } from "../../core/index/ownership.ts";
import { RpcRegistry } from "../../core/ws/registry.ts";
import { registerTaskImages } from "../../core/features/task-images.ts";
import { tempDir, test } from "../support/resources.ts";
import { nativeFixture } from "../support/native-fixture.ts";
import { nativeKind } from "../support/native.ts";
import {
  browserNativeID,
  browserSessionID,
  BrowserV2Native,
} from "../support/browser-native.ts";
import { waitFor } from "../support/opencode.ts";
import { WsClient } from "../support/ws-client.ts";
import type { TaskImagePage } from "@otk/protocol";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";

test("task image RPC selects each session owner, preserves input order and reports unsupported readers", async () => {
  const db = new OtkDb(await tempDir("image-routing-"), [
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const calls: string[] = [];
  const backend = (owner: string, supported = true): Harness => ({
    core: {
      kind: "fixture",
      version: "1",
      start: async () => {},
      stop: async () => {},
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("Unexpected body read")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: () => Promise.reject(new Error("Unexpected body read")),
      createSession: () => Promise.reject(new Error("Unexpected mutation")),
    },
    capabilities: supported
      ? {
        images: {
          list: (input) => {
            calls.push(`${owner}:${input.id}`);
            return Promise.resolve({
              id: input.id,
              count: 0,
              complete: true,
              items: [],
            });
          },
          attachment: () => Promise.resolve(null),
        },
      } satisfies Capabilities
      : {},
  });
  const host = backend("host"),
    other = backend("other"),
    missing = backend("missing", false);
  const instances = new InstanceRegistry({ id: "host", kind: "fixture" }, host);
  const otherRuntime = instances.add({ id: "other", kind: "fixture" }, other);
  const unsupported = instances.add(
    { id: "missing", kind: "fixture" },
    missing,
  );
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, ownership, { resolve: () => "host" });
  registerTaskImages(rpc);
  try {
    assert(
      ownership.scope(instances.default.publication()).claim("tstv1-first"),
    );
    assert(ownership.scope(otherRuntime.publication()).claim("tstv1-second"));
    assert(ownership.scope(unsupported.publication()).claim("tstv1-missing"));
    const input = {
      sessions: [{ id: "tstv1-second" }, { id: "tstv1-first" }, {
        id: "tstv1-missing",
      }],
      limit: 12,
      source: "attached",
    };
    const result = await rpc.dispatch("images.list", input) as {
      id: string;
      unsupported?: true;
    }[];
    assertEquals(result.map((r) => r.id), input.sessions.map((r) => r.id));
    assertEquals(result[2].unsupported, true);
    assertEquals(calls, ["other:tstv1-second", "host:tstv1-first"]);
    for (
      const invalid of [{ ...input, limit: 25 }, { ...input, source: "both" }, {
        ...input,
        sessions: [input.sessions[0], input.sessions[0]],
      }]
    ) {
      await assertRejects(() => rpc.dispatch("images.list", invalid));
    }
  } finally {
    await db.close();
  }
});

for (
  const blobs of nativeKind === "opencode-v2-server" ? [false, true] : [false]
) {
  test(`native task images preserve the exact read result with media_blob=${blobs}`, async () => {
    const f = await nativeFixture(
      { read: "allow" },
      nativeKind === "opencode-v2-server"
        ? { config: { experimental: { media_blob: blobs } } }
        : {},
    );
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
      path = join(f.oc.directory, "native-read.png");
    await Deno.writeFile(path, bytes);
    f.fake.queue({ tool: { name: "read", input: { filePath: path, path } } }, {
      chunks: ["Read the original screenshot."],
    });
    const server = await f.sidecar({ digest: { idlems: 1 } });
    const nativeSession = (await f.oc.createSession("Native images")).id,
      sessionID = browserSessionID(nativeSession),
      other = await f.oc.createSession("Unrelated image scope");
    const client = new WsClient(server.url);
    // This metadata-only consumer has no selected transcript/first-page lease.
    await client.connect(f.oc.directory);
    try {
      await client.rpc("session.prompt", {
        sessionID,
        mode: "normal",
        parts: [{ kind: "text", text: "Read the screenshot." }, {
          kind: "file",
          source: "upload",
          name: "original.png",
          mime: "image/png",
          dataBase64: png,
        }],
      });
      const read = (source: "attached" | "tool") =>
        client.rpc<TaskImagePage[]>("images.list", {
          sessions: [{ id: sessionID }],
          source,
          limit: 12,
        });
      const tool = await waitFor(
        () => read("tool"),
        (pages) => pages[0]?.items.length === 1 && pages[0].complete,
      );
      const user = await waitFor(
        () => read("attached"),
        (pages) => pages[0]?.items.length === 1,
      );
      assertEquals([tool[0].items[0].name, user[0].items[0].name], [
        "native-read.png",
        "original.png",
      ]);
      // The exact native item is authority, not the tool's now-changed backing path.
      await Deno.writeTextFile(path, "This is no longer an image");
      for (
        const [page, item] of [[tool[0], tool[0].items[0]], [
          user[0],
          user[0].items[0],
        ]] as const
      ) {
        const url = new URL("/api/inline-image", server.url);
        url.search = new URLSearchParams({
          session: page.id,
          message: item.messageID,
          part: item.partID,
        }).toString();
        const response = await fetch(url);
        assertEquals(response.status, 200);
        assertEquals(response.headers.get("Content-Type"), "image/png");
        assertEquals(await response.bytes(), bytes);

        url.searchParams.set("session", browserSessionID(other.id));
        const foreign = await fetch(url);
        assertEquals(foreign.status, 404);
        assertEquals(await foreign.text(), "Not found");

        url.searchParams.set("session", page.id);
        url.searchParams.set("part", item.partID.replace(/:\d+$/, ":999"));
        const wrongPart = await fetch(url);
        assertEquals(wrongPart.status, 404);
        assertEquals(await wrongPart.text(), "Not found");
      }
      // Pin the native ownership proof independently of OTK's SQL and API paths.
      const oc = f.oc;
      const v2 = oc instanceof BrowserV2Native
        ? await discoverV2(oc.native.serviceFile)
        : undefined;
      const pointMessage = (id: string) => {
        const path = `/session/${id}/message/${user[0].items[0].messageID}`;
        const url = new URL((v2 ? "/api" : "") + path, oc.nativeURL);
        if (!v2) url.searchParams.set("directory", oc.directory);
        return fetch(url, {
          headers: v2
            ? {
              ...serviceHeaders(v2.endpoint),
              ...(blobs
                ? { "X-OpenCode-Capabilities": "experimental-media-uri" }
                : {}),
            }
            : {},
        });
      };
      const owner = await pointMessage(browserNativeID(nativeSession));
      assertEquals(owner.status, 200);
      const body = await owner.json();
      assertEquals((v2 ? body.data : body.info).id, user[0].items[0].messageID);
      const foreign = await pointMessage(other.nativeID);
      assertEquals(foreign.status, 404);
      const error = await foreign.json();
      if (v2) assertEquals(error._tag, "MessageNotFoundError");
      using digest = new DatabaseSync(
        join(server.statePath, "readers", nativeKind, "digest.db"),
        { readOnly: true },
      );
      const table = nativeKind === "opencode-v2-server"
        ? "opcv2_transcript_image"
        : "opcv1_transcript_image";
      const rows = JSON.stringify(
        digest.prepare(`SELECT * FROM ${table} WHERE session_id=?`).all(
          sessionID,
        ),
      );
      assertEquals([
        rows.includes(png),
        rows.includes("data:"),
        rows.includes("media:"),
      ], [false, false, false]);
      using native = new DatabaseSync(f.oc.db, { readOnly: true });
      const representation = nativeKind === "opencode-v2-server"
        ? native.prepare(
          `WITH tools AS (
            SELECT p.data AS data FROM session_part p WHERE p.session_id=? AND p.type='tool'
            UNION ALL SELECT p.value FROM session_message m,json_each(m.data,'$.content') p
            WHERE m.session_id=? AND p.type='object' AND json_extract(p.value,'$.type')='tool'
          ) SELECT substr(json_extract(f.value,'$.uri'),1,6) AS source FROM tools,json_each(tools.data,'$.state.content') f
          WHERE f.type='object' AND json_extract(f.value,'$.mime') LIKE 'image/%' LIMIT 1`,
        ).get(browserNativeID(nativeSession), browserNativeID(nativeSession))
          ?.source
        : native.prepare(
          "SELECT substr(json_extract(f.value,'$.url'),1,5) AS source FROM part p,json_each(p.data,'$.state.attachments') f WHERE p.session_id=? AND json_extract(f.value,'$.mime') LIKE 'image/%' LIMIT 1",
        ).get(browserNativeID(nativeSession))?.source;
      assertEquals(
        String(representation).startsWith(blobs ? "media:" : "data:"),
        true,
      );
      console.log(
        "TOOL IMAGE NATIVE",
        JSON.stringify({
          version: f.oc.version,
          blobs,
          representation,
          indexed: tool[0].count,
          exactBytes: true,
          storedBytes: false,
        }),
      );
    } finally {
      client.close();
    }
  });
}
