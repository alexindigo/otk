// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { emptyContent, reduce } from "@otk/client";
import { mergePromptSelection } from "@otk/protocol";

Deno.test("V2 model selection replaces its variant in content and latest-prompt metadata", () => {
  const model = { provider: "fake", model: "first" },
    next = { provider: "fake", model: "second" };
  const first = reduce(emptyContent(), {
    op: "session.selection",
    selection: { agent: "build", model, variant: "deep" },
  });
  const wire = JSON.parse(
    JSON.stringify({
      op: "session.selection",
      selection: { model: next, variant: undefined },
    }),
  );
  assertEquals(reduce(first, wire).selection, {
    agent: "build",
    model: next,
    variant: undefined,
  });
  assertEquals(
    mergePromptSelection({
      id: "prompt",
      agent: "build",
      model,
      variant: "deep",
    }, wire.selection),
    { id: "prompt", agent: "build", model: next, variant: undefined },
  );
  assertEquals(
    mergePromptSelection({ model, variant: "deep" }, { agent: "plan" }),
    { agent: "plan", model, variant: "deep" },
  );
});
