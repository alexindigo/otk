// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { scaleReadiness } from "../support/scale-readiness.ts";
import { V2SessionScale } from "../support/v2-session-scale.ts";

const directory = "/scale/project";
type Query = { location: { directory: string } };

function scaleFixture(agents: () => { id: string }[]) {
  const calls: [string, string][] = [];
  const native: V2SessionScale = Object.create(V2SessionScale.prototype, {
    native: {
      value: {
        api: {
          model: {
            list({ location }: Query) {
              calls.push(["model", location.directory]);
              return Promise.resolve({ data: [] });
            },
          },
          agent: {
            list({ location }: Query) {
              calls.push(["agent", location.directory]);
              return Promise.resolve({ data: agents() });
            },
          },
        },
      },
    },
    manifest: { value: { sessions: [{ directory }, { directory }] } },
  });
  return { calls, native };
}

Deno.test("V2 scale readiness warms the model location and retries empty agent lists", async () => {
  const responses = [[], [], [{ id: "build" }, { id: "plan" }]];
  const { calls, native } = scaleFixture(() => responses.shift() ?? []);

  assertEquals(await scaleReadiness(native), [{
    directory,
    tools: ["build", "plan"],
  }]);
  assertEquals(calls, [
    ["model", directory],
    ["agent", directory],
    ["agent", directory],
    ["agent", directory],
  ]);
});

Deno.test("V2 scale readiness rejects when the deadline expires with no agents", async () => {
  const deadline = new AbortController();
  const firstEmpty = Promise.withResolvers<void>();
  const { calls, native } = scaleFixture(() => {
    firstEmpty.resolve();
    return [];
  });
  const timeout = new DOMException("Scale readiness timed out", "TimeoutError");
  const rejected = assertRejects(
    () => scaleReadiness(native, deadline.signal),
    DOMException,
  );

  await firstEmpty.promise;
  deadline.abort(timeout);

  assertStrictEquals(await rejected, timeout);
  assertEquals(calls, [["model", directory], ["agent", directory]]);
});
