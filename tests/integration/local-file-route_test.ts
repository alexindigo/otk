// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { HttpRequests } from "@otk/client";
import { nativeFixture } from "../support/native-fixture.ts";
import { test } from "../support/resources.ts";
import { browserSessionID } from "../support/browser-native.ts";
import { WsClient } from "../support/ws-client.ts";

test("local-file GET is authenticated before lookup and serves local HTML only as sandboxed plain text", async () => {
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
  const source = "<script>document.title='not executed'</script>";
  await Deno.writeTextFile(join(f.oc.directory, "page.html"), source);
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
    const response = await fetch(url, { headers: { Cookie: cookie } });
    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get("Content-Type"),
      "text/plain; charset=utf-8",
    );
    assertEquals(
      response.headers.get("Content-Security-Policy"),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    assertEquals(await response.text(), source);
  } finally {
    await client.close();
  }
});
