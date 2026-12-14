// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { awaitOperation, promptPost } from "../native-operation.ts";
import { V2OperationFailure } from "../native-failures.ts";

Deno.test("the native prompt fence runs after effect admission and before progress", async function testPromptDispatchFence() {
  const observed: string[] = [];
  const admitted = promptPost({
    beforeEffect() {
      observed.push("admitted");
      return Promise.resolve();
    },
    beforePrompt() {
      observed.push("prompt");
      return Promise.resolve();
    },
    progress(event) {
      observed.push(event.code);
    },
  });
  await admitted?.beforeEffect();
  assertEquals(observed, ["admitted", "prompt", "prompt-attempted"]);
  const refused = promptPost({
    beforeEffect() {
      return Promise.reject(new Error("Refused"));
    },
    beforePrompt() {
      observed.push("unexpected");
      return Promise.resolve();
    },
    progress() {
      observed.push("unexpected");
    },
  });
  await assertRejects(() => refused!.beforeEffect(), Error, "Refused");
  assertEquals(observed, ["admitted", "prompt", "prompt-attempted"]);
});

Deno.test("a hosted operation retains its classified rejection and safe facts", async function testHostedOperationRejection() {
  const thrown = {
    outcome: "rejected",
    code: "request-window-expired",
    text: "Request window expired",
    facts: { recovery: "Reconnect before trying again" },
  };
  const error = await assertRejects(
    () => awaitOperation(Promise.reject(thrown)),
    V2OperationFailure,
  );
  assertEquals(error.code, thrown.code);
  assertEquals(error.outcome, thrown.outcome);
  assertEquals(error.facts, {
    reason: thrown.text,
    recovery: thrown.facts.recovery,
  });
});
