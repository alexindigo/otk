// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { HttpRequests } from "@otk/client";
import { nativeFixture } from "../support/native-fixture.ts";
import { test } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

test("@menus authenticated welcome advertises only effective hydration settings", async () => {
  const fixture = await nativeFixture();
  const auth = {
    type: "password",
    username: "tester",
    password: "fixture-secret",
    secretkey: "01234567890123456789012345678901",
  };
  const hydration = { recentSessionsPerProject: 27, tasksPageSize: 73 };
  const server = await fixture.sidecar({ auth, hydration });
  let cookie: string | undefined;
  const http = new HttpRequests({
    base: new URL("/api/", server.url),
    async fetcher(input, options) {
      const headers = new Headers(options?.headers);
      headers.set("Origin", server.url);
      const response = await fetch(input, { ...options, headers });
      const value = response.headers.get("Set-Cookie");
      if (value) cookie = value.split(";", 1)[0];
      return response;
    },
  });
  try {
    await http.start("login", {
      username: auth.username,
      password: auth.password,
    }).result;
  } finally {
    await http.stop();
  }
  assert(cookie, "Login supplies the cookie for the WebSocket upgrade");
  const client = new WsClient(server.url, cookie);
  await client.connect();
  const welcome = client.frames.find((frame) => frame.t === "welcome");
  assert(welcome);
  assertEquals(welcome.hydrationSettings, hydration);
});
