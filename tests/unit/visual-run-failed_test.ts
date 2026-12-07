// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { failedRunMessages } from "../support/visual-run-failed.ts";

Deno.test("run-failed scene uses the native execution failure anchored to the reply's prompt", async () => {
  const sessionID = "tstv1-canonical-child";
  const messages = await failedRunMessages(sessionID);
  assertEquals(messages.map((row) => row.role), [
    "user",
    "assistant",
    "context",
  ]);
  const [prompt, reply, retained] = messages;
  assert(reply.role === "assistant" && retained.role === "context");
  assertEquals([reply.replyTo, retained.replyTo], [prompt.id, prompt.id]);
  const part = retained.parts[0];
  assert(part.kind === "external");
  assertEquals(part.failure?.code, "native.execution");
  assertEquals(part.failure?.facts?.status, 401);
  assertEquals(part.failure?.facts?.target?.sessionID, sessionID);
  assertEquals(part.failure?.facts?.record?.messageID, retained.id);
});
