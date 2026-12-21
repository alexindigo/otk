// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import {
  messageFactToMessage,
  reportedOutcomeTime,
} from "../../../../core/reports/bridge.ts";

const session = "tstv1-outcome" as SessionID;
const reply = (fact: Partial<MessageFact>): MessageFact => ({
  id: "reply",
  role: "assistant",
  time: { created: 100 },
  parts: [],
  ...fact,
});

Deno.test("a settled reported reply carries the native completion as its outcome", () => {
  const message = messageFactToMessage(
    session,
    reply({ time: { created: 100, completed: 900, lastOutput: 800 } }),
  );
  assert(message.role === "assistant");
  assertEquals(message.outcomeTime, {
    state: "known",
    at: 900,
    source: "completed",
  });
});

Deno.test("a terminal reply without completion uses its latest native output clock", () => {
  assertEquals(
    reportedOutcomeTime(reply({
      terminal: true,
      time: { created: 100, lastOutput: 300 },
      parts: [
        { id: "text", kind: "text", time: { start: 150, end: 400 } },
        {
          id: "tool",
          kind: "tool",
          call: {
            callID: "c",
            kind: "bash",
            status: "completed",
            time: { start: 200, end: 500 },
          },
        },
      ],
    })),
    { state: "known", at: 500, source: "part" },
  );
});

Deno.test("interrupted and failed replies are settled; usage timing is never substituted", () => {
  assertEquals(
    reportedOutcomeTime(reply({ interrupted: true, time: { created: 100 } })),
    {
      state: "unknown",
      reason: "No native completion, error or part timestamp was recorded.",
    },
  );
  assertEquals(
    reportedOutcomeTime(reply({
      runStatus: { turnID: "t", at: 700, state: "failed" },
      time: { created: 100, lastOutput: 600 },
    }))?.state,
    "known",
  );
});

Deno.test("a reply still streaming has no outcome time", () => {
  assertEquals(
    reportedOutcomeTime(reply({ time: { created: 100, lastOutput: 300 } })),
    undefined,
  );
  const message = messageFactToMessage(session, reply({}));
  assert(message.role === "assistant");
  assertEquals("outcomeTime" in message, false);
});
