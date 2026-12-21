// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { V2Client } from "../client.ts";
import { readActiveSessions } from "../place-activity.ts";

Deno.test("an unattached place counts live activity and refuses to infer idle from a failed inventory", async () => {
  const signal = new AbortController().signal;
  let busy = false;
  let inventoryFailed = false;
  function respond(url: RequestInfo | URL): Response {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    switch (path) {
      case "/api/session/active":
        return Response.json({
          data: busy ? { ses_active: { type: "running" } } : {},
        });
      case "/api/debug/location":
        return Response.json([{ directory: "/project" }]);
      case "/api/shell":
        return Response.json({
          data: busy
            ? [{
              id: "shell_running",
              status: "running",
              metadata: { sessionID: "ses_shell" },
              time: { started: 1 },
            }]
            : [],
        });
      case "/api/permission/request":
        return Response.json({
          data: busy ? [{ sessionID: "ses_active" }] : [],
        });
      case "/api/form":
        return inventoryFailed
          ? Response.json({ message: "inventory failed" }, { status: 403 })
          : Response.json({ data: busy ? [{ sessionID: "ses_form" }] : [] });
      default:
        throw new Error(`Unexpected activity read: ${path}`);
    }
  }
  const client = new V2Client(
    { endpoint: { url: "http://127.0.0.1:8100" }, pid: 42, version: "2.2.6" },
    1000,
    signal,
    (url) => Promise.resolve(respond(url)),
  );
  assertEquals(await readActiveSessions(client, signal), 0);
  busy = true;
  assertEquals(await readActiveSessions(client, signal), 3);
  busy = false;
  inventoryFailed = true;
  await assertRejects(() => readActiveSessions(client, signal));
});
