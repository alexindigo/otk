// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { helperFailureText } from "../failures.ts";
import type { ModelCatalog } from "@otk/protocol";

Deno.test("helper failure wording uses catalog labels without leaking route or model IDs", () => {
  const facts = {
    agent: "junior",
    model: { provider: "openai", model: "gpt-6.2-sol" },
  };
  const catalog: ModelCatalog = {
    defaultState: "unknown",
    providers: [{
      id: "openai",
      name: "OpenAI",
      models: [{
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        variants: [],
        status: "active",
        free: null,
      }],
    }],
  };
  assertEquals(
    helperFailureText(facts, catalog, "Dev agents"),
    "Junior couldn't start in Dev agents: its OpenAI connection doesn't offer GPT-6.2 Sol.",
  );
  assertEquals(
    helperFailureText(facts),
    "Junior couldn't start: its provider connection doesn't offer the assigned model.",
  );
});
