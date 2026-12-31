// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { HttpRequests } from "@otk/client";
import { nativeFixture } from "../support/native-fixture.ts";
import { test } from "../support/resources.ts";
import { browserSessionID } from "../support/browser-native.ts";
import { WsClient } from "../support/ws-client.ts";

test("local HTML requires authenticated minting and serves isolated token-authorized HTML and relative assets", async () => {
  const f = await nativeFixture();
  const server = await f.sidecar({
    auth: {
      type: "password",
      username: "tester",
      password: "fixture-secret",
      secretkey: "01234567890123456789012345678901",
    },
  });
  const session = browserSessionID((await f.oc.createSession("Local file")).id);
  const source =
    '<link rel="stylesheet" href="style.css"><script>document.title="not executed"</script>';
  await Deno.writeTextFile(join(f.oc.directory, "page.html"), source);
  await Deno.writeTextFile(
    join(f.oc.directory, "style.css"),
    "h1 { color: red }",
  );
  await Deno.writeTextFile(join(f.oc.directory, ".envrc"), "private");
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
  await client.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  try {
    const redirect = await fetch(url, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    assertEquals(redirect.status, 302);
    const view = new URL(redirect.headers.get("Location")!, url);
    const response = await fetch(view, { headers: { Origin: "null" } });
    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get("Content-Type"),
      "text/html; charset=utf-8",
    );
    const policy = response.headers.get("Content-Security-Policy")!;
    assert(policy.startsWith("sandbox allow-scripts; default-src 'none';"));
    assert(policy.includes("connect-src 'none'; form-action 'none';"));
    assert(
      policy.includes(
        `${view.origin}/api/local-file-view/${view.pathname.split("/")[3]}/`,
      ),
    );
    assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
    assertEquals(await response.text(), source);
    const css = await fetch(new URL("style.css", view), {
      headers: { Origin: "null" },
    });
    assertEquals(css.status, 200);
    assertEquals(css.headers.get("Content-Type"), "text/css; charset=utf-8");
    assertEquals(
      css.headers.get("Cross-Origin-Resource-Policy"),
      "cross-origin",
    );
    assertEquals(await css.text(), "h1 { color: red }");
    const denied = await fetch(new URL(".envrc", view));
    assertEquals(denied.status, 403);
    await denied.body?.cancel();
    await Deno.writeTextFile(
      join(f.oc.directory, "customer-notes.txt"),
      "private",
    );
    const sibling = await fetch(new URL("customer-notes.txt", view));
    assertEquals(sibling.status, 403);
    assertEquals(await sibling.json(), { code: "file-outside" });
    const invalid = await fetch(
      view.href.replace(/local-file-view\/[^/]+/, "local-file-view/invalid"),
    );
    assertEquals(invalid.status, 404);
    await invalid.body?.cancel();
    const mutation = await fetch(view, {
      method: "POST",
      headers: { Origin: server.url },
    });
    assertEquals(mutation.status, 401);
    await mutation.body?.cancel();
    const otherAPI = await fetch(
      new URL(
        "/api/local-file?session=" + session + "&path=page.html&token=" +
          view.pathname.split("/")[3],
        server.url,
      ),
      { headers: { Origin: "null" } },
    );
    assertEquals(otherAPI.status, 401);
    await otherAPI.body?.cancel();
    url.searchParams.set("raw", "1");
    const raw = await fetch(url, { headers: { Cookie: cookie } });
    assertEquals(raw.status, 200);
    assertEquals(raw.headers.get("Content-Type"), "text/plain; charset=utf-8");
    assertEquals(await raw.text(), source);
  } finally {
    await client.close();
  }
});
