// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { recoveredRetryMessages } from "../support/visual-recovered-retry.ts";

Deno.test("recovered retry scene retains one prompt, its two attempts and successful idle", () => {
  const sessionID = "opcv2-ses_visual_retry";
  const rows = recoveredRetryMessages(sessionID);
  assert(rows.every((row) => row.sessionID === sessionID));
  assertEquals(rows.map((row) => row.sourceOrder), [1, 2, 3, 4, 5, 6, 7]);
  const prompts = rows.filter((row) => row.role === "user");
  const attempts = rows.filter((row) => row.role === "assistant");
  assertEquals(prompts.length, 1);
  assertEquals(attempts.map((row) => row.replyTo), [
    prompts[0].id,
    prompts[0].id,
  ]);
  assertEquals(attempts[0].error?.message, "WebSocket closed with code 1006");
  assertEquals(attempts[1].error, undefined);
  assertEquals(rows[2].source?.kind, "opencode-v2/session.retry.scheduled");
  assertEquals(rows[5].source?.kind, "opencode-v2/idle");
});
