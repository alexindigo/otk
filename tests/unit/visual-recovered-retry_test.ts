// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Message, RpcResult } from "@otk/protocol";
import {
  recoveredRetryMessages,
  seedRecoveredRetry,
} from "../support/visual-recovered-retry.ts";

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

Deno.test("recovered retry seeds an active visit before replacing the transcript", async () => {
  const directory = "/projects/otk", sessionID = "tstv1-canonical-child";
  const previous = recoveredRetryMessages(sessionID).slice(0, 1);
  const messages: Message[] = [...previous];
  const visit = Promise.withResolvers<RpcResult<"projects.visit">>();
  const calls: unknown[] = [];
  const seeded = seedRecoveredRetry(
    {
      rpc(method, params) {
        calls.push([method, params]);
        return visit.promise;
      },
    },
    directory,
    sessionID,
    messages,
  );
  assertEquals(calls, [["projects.visit", { directory, active: true }]]);
  assertEquals(messages, previous);
  visit.resolve({ directory, added: true, inactive: false, lastVisit: 1 });
  await seeded;
  assertEquals(messages, recoveredRetryMessages(sessionID));
});

Deno.test("recovered retry does not seed the transcript without a project visit", async () => {
  const messages: Message[] = [];
  await assertRejects(
    () =>
      seedRecoveredRetry(
        { rpc: () => Promise.resolve(null) },
        "/projects/otk",
        "tstv1-canonical-child",
        messages,
      ),
    Error,
    "Missing recovered retry project",
  );
  assertEquals(messages, []);
});
