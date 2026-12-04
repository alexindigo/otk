// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { AssistantMessage, PublicFailure } from "@otk/protocol";
import { isRunFailureRecord, runStatusFeedback } from "../failure-features.ts";

const message: AssistantMessage = {
  id: "reply",
  sessionID: "opcv2-ses_review",
  role: "assistant",
  agent: "junior",
  model: { provider: "openai", model: "gpt-6.1-sol" },
  time: { created: 1, completed: 2 },
  terminal: true,
  interrupted: false,
  cost: null,
  tokens: {
    input: null,
    output: null,
    reasoning: null,
    cache: { read: null, write: null },
  },
  parts: [],
  error: { kind: "usage-limit", message: "The usage limit has been reached" },
};
const retained: PublicFailure = {
  code: "native.execution",
  retry: "none",
  diagnosticID: "execution-review",
  facts: {
    target: { sessionID: message.sessionID },
    record: { messageID: "retained-failure" },
    reason: message.error!.message,
  },
};
Deno.test("published failure retains diagnostic facts and offers no rerun", () => {
  const feedback = runStatusFeedback({
    turnID: message.id,
    at: 2,
    state: "failed",
    failure: retained,
    cause: message.error!.message,
  }, () => {
    throw new Error("no action may be offered on failure");
  });
  assertEquals(feedback?.text, `Failed: ${message.error!.message}`);
  assertEquals(feedback?.failure?.value, retained);
  assertEquals(feedback?.failure?.reference, undefined);
  assertEquals(feedback?.action, undefined);
});
Deno.test("only a scheduled retry gets neutral transient feedback", () => {
  let opened = false;
  const feedback = runStatusFeedback({
    turnID: message.id,
    at: 1,
    state: "retrying",
    attempt: 2,
    cause: "Network closed",
  }, () => {
    opened = true;
  });
  assertEquals(feedback?.kind, "pending");
  assertEquals(feedback?.text, "Retrying (attempt 2)");
  feedback?.action?.run();
  assertEquals(opened, true);
  assertEquals(
    runStatusFeedback({ turnID: message.id, at: 2, state: "done" }),
    undefined,
  );
});

Deno.test("a run verdict's retained diagnostic does not turn into a record in reverted history", () => {
  const part = {
    kind: "external",
    id: "record",
    name: "diagnostic",
    failure: { ...retained, facts: { ...retained.facts, runVerdict: true } },
  } as const;
  assertEquals(isRunFailureRecord(undefined, part), true);
  assertEquals(
    isRunFailureRecord(undefined, { ...part, failure: retained }),
    false,
  );
});
