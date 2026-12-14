// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { helperResultFailure } from "../helper-failure.ts";
import { mapMessage } from "../map.ts";
import type { NativeMessage } from "../messages.ts";

Deno.test("native helper error envelopes carry public cause and recovery beside the activity", () => {
  const message = mapMessage(
    {
      id: "msg_helper",
      type: "synthetic",
      time: { created: 200 },
      description: "SD settings store helper",
      text:
        '<subagent sessionID="ses_child" state="error" description="SD settings store helper">\nUsage limit reached\n</subagent>',
      metadata: {
        source: "subagent",
        childID: "ses_child",
        agent: "junior",
        state: "error",
      },
    } as NativeMessage,
    "opcv2-ses_parent",
    { order: 1 },
  );
  const part = message.parts[0];
  assertEquals(part.kind, "external");
  if (part.kind !== "external") throw new Error("Missing record");
  assertEquals(part.activity?.title, "failed");
  assertEquals(part.activity?.summary?.plural, "helpers failed");
  assertEquals(part.failure?.facts?.reason, "Usage limit reached");
  assertEquals(part.failure?.facts?.target?.sessionID, "opcv2-ses_child");
  assertEquals(part.failure?.facts?.recovery, undefined);
});

Deno.test("V2 prefers the native routing failure over result prose", () => {
  const message = mapMessage(
    {
      id: "msg_helper_model",
      type: "synthetic",
      time: { created: 200 },
      description: "Review the patch",
      text:
        '<subagent sessionID="ses_child" state="error" description="Review the patch">\nUnknown native failure\n</subagent>',
      metadata: {
        source: "subagent",
        childID: "ses_child",
        agent: "junior",
        state: "error",
        error: {
          type: "provider.no-route",
          message: "Model unavailable: openai/gpt-6.2-sol",
        },
      },
    } as NativeMessage,
    "opcv2-ses_parent",
    { order: 1 },
  );
  const part = message.parts[0];
  if (part.kind !== "external") throw new Error("Missing record");
  assertEquals(part.failure?.facts?.helperStart, {
    agent: "junior",
    model: { provider: "openai", model: "gpt-6.2-sol" },
  });
  assertEquals(part.failure?.facts?.recovery, undefined);
});

Deno.test("a named native missing-model cause provides helper retry selection", function testHelperFailureModel() {
  const facts = { reason: "Native helper could not start" };
  const cause = {
    name: "ProviderModelNotFoundError",
    data: { providerID: "provider", modelID: "model" },
  };
  const failure = helperResultFailure(
    facts,
    "one",
    "child",
    undefined,
    cause,
    "agent",
  );
  assertEquals(failure.facts?.helperStart, {
    model: { provider: "provider", model: "model" },
    agent: "agent",
  });
  const unclassified = helperResultFailure(facts, "two", "child", undefined, {
    message: "Model not found: provider/model",
  });
  assertEquals(unclassified.facts?.helperStart, undefined);
});
