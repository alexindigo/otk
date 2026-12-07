// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  helperResultFailure,
  unavailableHelperModel,
} from "../helper-failure.ts";

Deno.test("only the exact native model-resolution error marks a helper unable to start", () => {
  const reason = "Model unavailable: provider/model";
  assertEquals(unavailableHelperModel(reason), {
    provider: "provider",
    model: "model",
  });
  assertEquals(unavailableHelperModel(`${reason}\nMore output`), undefined);
  assertEquals(unavailableHelperModel(`Test result: ${reason}`), undefined);
  assertEquals(
    unavailableHelperModel({ type: "provider.no-route", message: reason }),
    {
      provider: "provider",
      model: "model",
    },
  );
  assertEquals(
    unavailableHelperModel({
      name: "ProviderModelNotFoundError",
      data: { providerID: "provider", modelID: "model" },
    }),
    { provider: "provider", model: "model" },
  );
});

Deno.test("the shared helper failure owner preserves its cause and never supplies recovery prose", () => {
  const reason = "Model unavailable: provider/model";
  const failure = helperResultFailure(
    { reason, recovery: "Retry it.", details: "Catalog changed" },
    "receipt",
    "child",
    "Run checks",
    reason,
    "junior",
  );
  assertEquals(failure.facts?.helperStart, {
    model: { provider: "provider", model: "model" },
    agent: "junior",
  });
  assertEquals(failure.facts?.details, "Catalog changed");
  assertEquals(failure.facts?.target?.sessionID, "child");
  assertEquals(failure.facts?.recovery, undefined);
});
