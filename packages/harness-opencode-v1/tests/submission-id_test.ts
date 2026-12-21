// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { prompt } from "../prompt.ts";
import type { Client } from "../client.ts";
import type { Directory } from "../directory.ts";

Deno.test("V1 sends and returns the caller-captured native prompt identity", async () => {
  let sent: unknown;
  const client = {
    request(_path: string, options: { body: unknown }) {
      sent = options.body;
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  } as unknown as Client;
  const directory = {
    resolve: () => Promise.resolve("/workspace"),
  } as unknown as Directory;
  const id = "msg_123456789abcdef01234567890";
  const receipt = await prompt(client, directory, () => {}).prompt({
    sessionID: "opcv1-ses_pending",
    messageID: id,
    mode: "normal",
    parts: [{ kind: "text", text: "Preserve this identity" }],
  });
  assertEquals((sent as { messageID: string }).messageID, id);
  assertEquals(receipt, { messageID: id, state: "accepted" });
});
