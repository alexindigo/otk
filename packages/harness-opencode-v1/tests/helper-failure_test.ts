// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { recordPart } from "../records.ts";
import { helperResultFailure } from "../helper-failure.ts";

Deno.test("V1 task_error is a public helper failure, not hidden result prose", () => {
  const part = recordPart({
    id: "part_helper",
    messageID: "msg_helper",
    sessionID: "ses_parent",
    type: "text",
    synthetic: true,
    text:
      '<task id="ses_child" state="error">\n<summary>SD store</summary>\n<task_error>\nUsage limit reached\n</task_error>\n</task>',
  });
  assertEquals(part.activity?.summary?.plural, "helpers failed");
  assertEquals(part.publicFailure?.facts?.reason, "Usage limit reached");
  assertEquals(part.publicFailure?.facts?.target?.sessionID, "opcv1-ses_child");
  assertEquals(part.publicFailure?.facts?.recovery, undefined);
});

Deno.test("V1 retains an unavailable helper model without claiming successful work", () => {
  const part = recordPart({
    id: "part_helper_model",
    messageID: "msg_helper",
    sessionID: "ses_parent",
    type: "text",
    synthetic: true,
    text:
      '<task id="ses_child" state="error">\n<summary>Review the patch</summary>\n<task_error>\nModel not found: openai/gpt-6.2-sol. Did you mean: gpt-6.1-sol?\n</task_error>\n</task>',
  });
  assertEquals(part.publicFailure?.facts?.helperStart?.model, {
    provider: "openai",
    model: "gpt-6.2-sol",
  });
  assertEquals(part.publicFailure?.facts?.target?.sessionID, "opcv1-ses_child");
  assertEquals(part.publicFailure?.facts?.recovery, undefined);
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
