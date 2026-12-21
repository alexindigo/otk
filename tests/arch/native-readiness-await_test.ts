// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";

/** A readiness gate that is not awaited cannot park its request: a pending
 * owner rejects detached, and the effect proceeds before native readiness. */
function unawaitedReadiness(text: string, path: string): string[] {
  if (!text.includes("requireNativeReady")) return [];
  const source = new Source(text, path);
  return source.calls("requireNativeReady").flatMap((call) => {
    let parent = source.parent.get(call);
    while (parent?.type === "TSNonNullExpression") {
      parent = source.parent.get(parent);
    }
    return parent?.type === "AwaitExpression" ||
        parent?.type === "ReturnStatement"
      ? []
      : [`${path}:${call.loc?.start.line}`];
  });
}

Deno.test("every native readiness gate is awaited before its effect", async () => {
  const found: string[] = [];
  let calls = 0;
  for (const [path, text] of await productionSources()) {
    if (
      !/\.[cm]?tsx?$/.test(path) || !text.includes("requireNativeReady")
    ) continue;
    calls += new Source(text, path).calls("requireNativeReady").length;
    found.push(...unawaitedReadiness(text, path));
  }
  assert(calls > 0, "the readiness gate inventory is empty");
  assertEquals(found, []);
});

Deno.test("the readiness gate rule rejects a detached call", () => {
  const detached = `async function f(ctx) {
    ctx.execution?.requireNativeReady?.(target);
  }`;
  const awaited = `async function f(ctx) {
    await ctx.execution?.requireNativeReady?.(target);
    if (ready) await execution?.requireNativeReady?.(target);
  }`;
  assertEquals(unawaitedReadiness(detached, "detached.ts"), ["detached.ts:2"]);
  assertEquals(unawaitedReadiness(awaited, "awaited.ts"), []);
});
