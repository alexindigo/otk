// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { failedRunMessages } from "../support/visual-run-failed.ts";
import { VISUAL_TIME } from "../support/visual-canon-content.ts";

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
  assertEquals(retained.sourceOrder, 3.5);
  assertEquals(retained.outcomeTime, {
    state: "known",
    at: VISUAL_TIME - 46_000,
    source: "error",
  });
  assertEquals(retained.source, undefined);
  assertEquals(part.source, undefined);
  assertEquals(part.failure?.diagnosticID, "execution:evt_visual_failed_idle");
  assertEquals(
    part.failure?.facts?.reason,
    "The provider refused the release check.",
  );
  assert(retained.runStatus?.state === "failed");
  assertEquals(retained.runStatus.turnID, prompt.id);
  assertEquals(
    retained.runStatus.failure?.diagnosticID,
    part.failure?.diagnosticID,
  );
});
