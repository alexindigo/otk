// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { HttpRequests } from "@otk/client";
import { nativeFixture } from "../support/native-fixture.ts";
import { test } from "../support/resources.ts";
import { browserSessionID } from "../support/browser-native.ts";
import { WsClient } from "../support/ws-client.ts";
import { waitFor } from "../support/wait-for.ts";

test("local HTML and relative assets use normal authenticated path serving with real MIME types", async () => {
  const f = await nativeFixture();
  const session = browserSessionID((await f.oc.createSession("Local file")).id);
  const source =
    '<base href="./"><link rel="stylesheet" href="style.css"><script src="app.js"></script>' +
    "<h1>Large HTML</h1>" + " ".repeat(300 * 1024);
  await Deno.writeTextFile(join(f.oc.directory, "page.html"), source);
  await Deno.writeTextFile(
    join(f.oc.directory, "style.css"),
    "h1 { color: red }",
  );
  await Deno.writeTextFile(
    join(f.oc.directory, "app.js"),
    "window.loaded=true",
  );
  await Deno.writeTextFile(join(f.oc.directory, "data.json"), '{"ready":true}');
  await Deno.writeTextFile(join(f.oc.directory, ".envrc"), "private");
  const server = await f.sidecar({
    auth: {
      type: "password",
      username: "tester",
      password: "fixture-secret",
      secretkey: "01234567890123456789012345678901",
    },
  });
  const url = new URL("/api/local-file", server.url);
  url.search = new URLSearchParams({ session, path: "page.html" }).toString();
  const unauthenticated = await fetch(url);
  assertEquals(unauthenticated.status, 401);
  assertEquals(await unauthenticated.json(), { code: "unauthenticated" });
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
  } finally {
    await http.stop();
  }
  assert(cookie);
  const client = new WsClient(server.url, cookie);
  await client.connect(f.oc.directory, session);
  // A transport connection does not imply that the session directory is published.
  await waitFor(
    () => client.entry(session)?.directory,
    (value) => value === f.oc.directory,
  );
  try {
    const preview = await client.rpc<{ kind: string }>("file.preview", {
      sessionID: session,
      path: "page.html",
    });
    assertEquals(preview.kind, "text");
    const redirect = await fetch(url, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    assertEquals(redirect.status, 302, await redirect.text());
    const view = new URL(redirect.headers.get("Location")!, url);
    assert(view.pathname.startsWith("/api/local-file/" + session + "/"));
    const anonymous = await fetch(view);
    assertEquals(anonymous.status, 401);
    await anonymous.body?.cancel();
    const response = await fetch(view, { headers: { Cookie: cookie } });
    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
    assertEquals(response.headers.get("Content-Security-Policy"), null);
    assertEquals(await response.text(), source);
    for (
      const [path, mime] of [
        ["style.css", "text/css; charset=utf-8"],
        ["app.js", "text/javascript; charset=utf-8"],
        ["data.json", "application/json; charset=utf-8"],
      ]
    ) {
      const assetURL = new URL(path + "?v=2", view);
      const refused = await fetch(assetURL);
      assertEquals(refused.status, 401);
      await refused.body?.cancel();
      const asset = await fetch(assetURL, { headers: { Cookie: cookie } });
      assertEquals(asset.status, 200);
      assertEquals(asset.headers.get("Content-Type"), mime);
      await asset.body?.cancel();
    }
    const denied = await fetch(new URL(".envrc", view), {
      headers: { Cookie: cookie },
    });
    assertEquals(denied.status, 403);
    await denied.body?.cancel();
    url.searchParams.set("raw", "1");
    const raw = await fetch(url, { headers: { Cookie: cookie } });
    assertEquals(raw.status, 200);
    assertEquals(raw.headers.get("Content-Type"), "text/plain; charset=utf-8");
    assertEquals(await raw.text(), source);
  } finally {
    await client.close();
  }
});
