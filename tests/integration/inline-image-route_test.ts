// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { nativeFixture } from "../support/native-fixture.ts";
import { test } from "../support/resources.ts";
import { HttpRequests } from "@otk/client";
import { WsClient } from "../support/ws-client.ts";
import { browserSessionID } from "../support/browser-native.ts";

test("inline image HTTP and RPC admit only authenticated, same-policy image reads", async (t) => {
  const f = await nativeFixture();
  const server = await f.sidecar({
    images: { maxbytes: 1024 },
    auth: {
      type: "password",
      username: "tester",
      password: "fixture-secret",
      secretkey: "01234567890123456789012345678901",
    },
  });
  const session = browserSessionID((await f.oc.createSession("Images")).id);
  const url = (path: string, id = session) =>
    new URL(
      `/api/inline-image?${new URLSearchParams({ session: id, path })}`,
      server.url,
    );
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc1sAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  const outside = join(f.oc.root, "outside.png");
  await Deno.writeFile(outside, png);
  await Deno.writeFile(join(f.oc.directory, "picture"), png);
  await Deno.writeFile(join(f.oc.directory, ".hidden.png"), png);
  await Deno.writeTextFile(join(f.oc.directory, "notes.png"), "plain notes");
  const oversized = new Uint8Array(1025);
  oversized.set(png);
  await Deno.writeFile(join(f.oc.directory, "oversized.png"), oversized);
  await Deno.writeTextFile(
    join(f.oc.directory, "drawing.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><title>Drawing</title></svg>',
  );
  await Deno.writeTextFile(
    join(f.oc.directory, "invalid.svg"),
    "<!DOCTYPE svg><svg/>",
  );

  await t.step("auth protects the endpoint before file lookup", async () => {
    const response = await fetch(url("picture"));
    assertEquals(response.status, 401);
    assertEquals(await response.json(), { code: "unauthenticated" });
  });

  let cookie = "";
  const http = new HttpRequests({
    base: new URL("/api/", server.url),
    async fetcher(input, options) {
      const headers = new Headers(options?.headers);
      headers.set("Origin", server.url);
      const response = await fetch(input, { ...options, headers });
      const value = response.headers.get("set-cookie");
      if (value) cookie = value.split(";", 1)[0];
      return response;
    },
  });
  try {
    await http.start("login", {
      username: "tester",
      password: "fixture-secret",
    }).result;
    assert(cookie);
  } finally {
    await http.stop();
  }
  // HTTP health admits login before native session identities are authoritative.
  const client = new WsClient(server.url, cookie);
  await client.connect(f.oc.directory, session);
  await client.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  const get = (path: string, headers: HeadersInit = {}, id = session) => {
    const sending = new Headers(headers);
    sending.set("Cookie", cookie);
    return fetch(url(path, id), { headers: sending });
  };

  await t.step(
    "content type, sandbox, nosniff, CORP and conditional response",
    async () => {
      for (
        const [path, mime] of [["picture", "image/png"], [
          "drawing.svg",
          "image/svg+xml",
        ]]
      ) {
        const response = await get(path, { Origin: server.url });
        assertEquals(response.status, 200);
        assertEquals(response.headers.get("content-type"), mime);
        assertEquals(response.headers.get("x-content-type-options"), "nosniff");
        assertStringIncludes(
          response.headers.get("content-security-policy") ?? "",
          "sandbox",
        );
        assertEquals(
          response.headers.get("cross-origin-resource-policy"),
          "same-origin",
        );
        assertEquals(
          response.headers.get("cache-control"),
          "private, no-cache",
        );
        assertEquals(
          await response.bytes(),
          await Deno.readFile(join(f.oc.directory, path)),
        );
        const etag = response.headers.get("etag");
        assert(etag);
        const cached = await get(path, { "If-None-Match": etag });
        assertEquals(cached.status, 304);
        assertEquals(cached.headers.get("etag"), etag);
        assertEquals(await cached.text(), "");
      }
    },
  );

  await t.step(
    "origin and fetch-site checks reject forbidden origins",
    async () => {
      for (
        const headers of [
          new Headers({ Origin: "https://foreign.invalid" }),
          new Headers({ Origin: "null" }),
          new Headers({ "Sec-Fetch-Site": "cross-site" }),
        ]
      ) {
        const response = await get("picture", headers);
        assertEquals(response.status, 403);
        assertEquals(await response.json(), { code: "origin" });
      }
    },
  );

  const paths = [
    outside,
    "missing.png",
    "notes.png",
    ".hidden.png",
    "invalid.svg",
    "oversized.png",
  ];
  const reasons = [
    "outside",
    "missing",
    "not-image",
    "denied",
    "not-image",
    "too-large",
  ];
  await t.step("refusals never expose host paths or HTML", async () => {
    for (const [i, path] of paths.entries()) {
      const response = await get(path);
      const reason = reasons[i];
      assertEquals(response.status, [403, 404, 415, 403, 415, 413][i]);
      const body = await response.text();
      assert(!body.includes(f.oc.root));
      assert(!body.startsWith("<"));
      assertEquals(response.headers.get("x-content-type-options"), "nosniff");
      assertEquals(response.headers.get("cache-control"), "no-store");
      if (response.status === 404) {
        assertStringIncludes(
          response.headers.get("content-type") ?? "",
          "text/plain",
        );
        assertEquals(body, "Not found");
      } else {
        assertStringIncludes(
          response.headers.get("content-type") ?? "",
          "application/json",
        );
        assertEquals(JSON.parse(body), { code: `image-${reason}` });
      }
    }
    const unknown = await get(
      "picture",
      {},
      session.slice(0, -1) + (session.endsWith("A") ? "B" : "A"),
    );
    assertEquals(unknown.status, 404);
    assertEquals(await unknown.text(), "Not found");
    const invalid = await fetch(
      server.url + "/api/inline-image?session=" + session,
      { headers: { Cookie: cookie } },
    );
    assertEquals(invalid.status, 400);
    assertEquals(await invalid.json(), { code: "params" });
  });

  await t.step("RPC agrees with HTTP on refusal reasons", async () => {
    const facts = await client.rpc<{ status: string; reason: string }[]>(
      "file.images",
      { sessionID: session, paths },
    );
    assertEquals(
      facts.map((fact) => [fact.status, fact.reason]),
      reasons.map((reason) => ["unavailable", reason]),
    );
    await client.close();
  });
});

test("file.roots.grant unlocks scoped inline images, previews, and local files and broadcasts file.roots.changed", async () => {
  const f = await nativeFixture();
  const server = await f.sidecar({
    images: { maxbytes: 1024 * 1024 },
  });
  const secondDir = join(f.oc.root, "other-project");
  await Deno.mkdir(secondDir, { recursive: true });

  const sessionA = browserSessionID((await f.oc.createSession("A")).id);
  const sessionB = browserSessionID((await f.oc.createSession("B")).id);

  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc1sAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  const folderSession = join(f.oc.root, "outside-session");
  const folderProject = join(f.oc.root, "outside-project");
  const folderAll = join(f.oc.root, "outside-all");
  for (const dir of [folderSession, folderProject, folderAll]) {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeFile(join(dir, "shot.png"), png);
  }
  const imgSession = join(folderSession, "shot.png");
  const imgProject = join(folderProject, "shot.png");
  const imgAll = join(folderAll, "shot.png");

  const client = new WsClient(server.url);
  await client.connect(f.oc.directory, sessionA);
  await client.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );

  try {
    const otherCreated = await client.rpc<{ id: string }>("session.create", {
      directory: secondDir,
      title: "Other",
    });
    const sessionOther = otherCreated.id;

    const inlineGet = (id: string, path: string) =>
      fetch(
        new URL(
          `/api/inline-image?${new URLSearchParams({ session: id, path })}`,
          server.url,
        ),
      );
    const localGet = (id: string, path: string) =>
      fetch(
        new URL(
          `/api/local-file?${new URLSearchParams({ session: id, path })}`,
          server.url,
        ),
      );

    // Initially blocked
    assertEquals((await inlineGet(sessionA, imgSession)).status, 403);
    assertEquals((await localGet(sessionA, imgSession)).status, 403);

    // Reject invalid/root/credential folders
    await assertRejects(() =>
      client.rpc("file.roots.grant", {
        sessionID: sessionA,
        path: "/root.png",
        scope: "session",
      })
    );
    await assertRejects(() =>
      client.rpc("file.roots.grant", {
        sessionID: sessionA,
        path: "~/.ssh/id.png",
        scope: "session",
      })
    );

    // 1. Session scope: unlocks sessionA only, broadcasts file.roots.changed
    const sessionChanged = client.wait((frame) =>
      frame.t === "file.roots.changed" && frame.scope === "session" &&
      frame.scopeID === sessionA && frame.path === dirname(imgSession)
    );
    const sessionGrant = await client.rpc<{
      folder: string;
      scope: string;
      scopeID: string;
    }>("file.roots.grant", {
      sessionID: sessionA,
      path: imgSession,
      scope: "session",
    });
    assertEquals(sessionGrant, {
      folder: folderSession,
      scope: "session",
      scopeID: sessionA,
    });
    await sessionChanged;

    const [factA] = await client.rpc<{ status: string }[]>("file.images", {
      sessionID: sessionA,
      paths: [imgSession],
    });
    assertEquals(factA.status, "image");
    assertEquals((await inlineGet(sessionA, imgSession)).status, 200);
    assertEquals((await localGet(sessionA, imgSession)).status, 200);
    const previewA = await client.rpc<{ kind: string }>("file.preview", {
      sessionID: sessionA,
      path: imgSession,
    });
    assertEquals(previewA.kind, "image");

    // Sibling session in same project remains blocked for session-scoped grant
    const [factBBlocked] = await client.rpc<
      { path: string; status: string; reason?: string; grantFolder?: string }[]
    >("file.images", {
      sessionID: sessionB,
      paths: [imgSession],
    });
    assertEquals(factBBlocked, {
      path: imgSession,
      status: "unavailable",
      reason: "outside",
      grantFolder: folderSession,
    });
    assertEquals((await inlineGet(sessionB, imgSession)).status, 403);

    // 2. Project scope: unlocks sibling sessionB in same project, keeps other project blocked
    const projectChanged = client.wait((frame) =>
      frame.t === "file.roots.changed" && frame.scope === "project" &&
      frame.path === folderProject
    );
    await client.rpc("file.roots.grant", {
      sessionID: sessionA,
      path: imgProject,
      scope: "project",
    });
    await projectChanged;

    assertEquals((await inlineGet(sessionB, imgProject)).status, 200);
    assertEquals((await inlineGet(sessionOther, imgProject)).status, 403);

    // 3. All scope: unlocks unrelated project too
    const allChanged = client.wait((frame) =>
      frame.t === "file.roots.changed" && frame.scope === "all" &&
      frame.scopeID === "*" && frame.path === folderAll
    );
    await client.rpc("file.roots.grant", {
      sessionID: sessionA,
      path: imgAll,
      scope: "all",
    });
    await allChanged;

    assertEquals((await inlineGet(sessionOther, imgAll)).status, 200);
    assertEquals((await localGet(sessionOther, imgAll)).status, 200);
  } finally {
    await client.close();
  }
});

test("file.roots.grant rejects when local images are disabled via empty images.roots", async () => {
  const f = await nativeFixture();
  const server = await f.sidecar({
    images: { roots: [] },
  });
  const session = browserSessionID((await f.oc.createSession("Disabled")).id);
  const client = new WsClient(server.url);
  await client.connect(f.oc.directory, session);
  await client.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  try {
    await assertRejects(() =>
      client.rpc("file.roots.grant", {
        sessionID: session,
        path: join(f.oc.root, "outside.png"),
        scope: "session",
      })
    );
  } finally {
    await client.close();
  }
});
