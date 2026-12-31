// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  callAction,
  Client,
  type NativeOperation,
  promptEffect,
} from "../client.ts";
import { NativeOperationFailure } from "../native-failures.ts";

const config = {
  url: "http://fixture",
  username: "",
  password: "",
  db: "",
  heartbeattimeout: 25,
  reconnectmax: 30,
  requestms: 1000,
};

for (const hook of ["beforeEffect", "beforePrompt"] as const) {
  for (const outcome of ["unavailable", "rejected"] as const) {
    Deno.test(`${hook} preserves classified ${outcome} before any HTTP effect`, async function testCallbackFailure() {
      let posts = 0;
      const client = new Client(config, () => {
        posts++;
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      const operation: NativeOperation = {
        signal: new AbortController().signal,
        progress() {},
        checkpoint: () => Promise.resolve(),
        beforeEffect: () => Promise.resolve(),
        [hook]: () =>
          Promise.reject({
            outcome,
            code: "automation.expired",
            text: "Expired before POST",
            facts: {
              status: 409,
              recovery: "Start a new turn",
              private: "drop",
            },
          }),
      };
      const error = await assertRejects(() =>
        client.request("/effect", {
          lane: "interactive",
          method: "POST",
          classification: "effect",
          operation: hook === "beforePrompt"
            ? promptEffect(operation)
            : operation,
        }), NativeOperationFailure);
      assertEquals({ outcome: error.outcome, code: error.code, posts }, {
        outcome,
        code: "automation.expired",
        posts: 0,
      });
      assertEquals(error.facts, {
        reason: "Expired before POST",
        status: 409,
        recovery: "Start a new turn",
      });
    });
  }
}

Deno.test("callAction preserves the host callback failure at the native boundary", async function testHostedCallbackFailure() {
  const error = await callAction({
    signal: new AbortController().signal,
    operation: {
      intent: "automation",
      beforeEffect: () =>
        Promise.reject({
          outcome: "unavailable",
          code: "automation.expired",
          text: "Expired before POST",
        }),
      progress() {},
      checkpoint: () => Promise.resolve(),
      wait: ({ until }) => until,
    },
  }, (operation) => operation.beforeEffect()).then(
    () => undefined,
    (error: { outcome: string; code: string; text: string }) => error,
  );
  assertEquals(
    error && { outcome: error.outcome, code: error.code, text: error.text },
    {
      outcome: "unavailable",
      code: "automation.expired",
      text: "Expired before POST",
    },
  );
});

Deno.test("post-fence transport failures remain ambiguous even when shaped like classified facts", async function testTransportFailure() {
  let posts = 0;
  const client = new Client(config, () => {
    posts++;
    return Promise.reject({
      outcome: "unavailable",
      code: "automation.expired",
      text: "Transport failure",
    });
  });
  const error = await assertRejects(() =>
    client.request("/effect", {
      lane: "interactive",
      method: "POST",
      classification: "effect",
      operation: {
        signal: new AbortController().signal,
        beforeEffect: () => Promise.resolve(),
      },
    }), NativeOperationFailure);
  assertEquals({ outcome: error.outcome, code: error.code, posts }, {
    outcome: "unknown",
    code: "native.unknown",
    posts: 1,
  });
});
