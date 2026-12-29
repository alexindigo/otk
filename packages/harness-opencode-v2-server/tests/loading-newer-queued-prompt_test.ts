// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inboxMessage } from "../classify.ts";
import { opencodeV2SessionID } from "../ids.ts";

Deno.test("queued claude-agent inboxMessage emits a queued user record without active progress", () => {
  const sid = opencodeV2SessionID.encode("ses_pilot");
  const queued = inboxMessage(
    "msg_queued_1",
    {
      type: "user",
      delivery: "queue",
      payload: {
        text: "Next task once idle",
        agent: "build",
        model: { providerID: "claude-agent", id: "opus" },
      },
    },
    2000,
    sid,
    { order: 2 },
  );
  assertEquals(queued.role, "user");
  assertEquals(queued.id, "msg_queued_1");
  assertEquals(queued.role === "user" && queued.inbox?.delivery, "queue");
});
