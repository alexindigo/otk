// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";

function includesHelperRecovery(source: string): boolean {
  return /["'`](?:open\s+(?:the\s+)?(?:helper|task)\s+to\b|(?:please\s+)?retry\b)|\bthen\s+retry\b/i
    .test(source);
}

Deno.test("helper failure owners cannot tell users to open or retry a failed helper", async () => {
  assert(includesHelperRecovery('recovery: "Open the helper to retry it."'));
  assert(includesHelperRecovery('recovery: "Check your quota, then retry."'));
  assertEquals(includesHelperRecovery('label: "Open helper"'), false);
  const root = new URL("../../packages/", import.meta.url);
  const shared = await Deno.readTextFile(
    new URL("harness/helper-failure.ts", root),
  );
  const presentation = await Deno.readTextFile(
    new URL("client/failures.ts", root),
  );
  const owner = presentation.split("export function helperFailureText(")[1]
    ?.split("export function sameView(")[0];
  assert(owner);
  assert(!includesHelperRecovery(shared + owner));
  for (const dialect of ["opencode-v1", "opencode-v2-server"]) {
    const codec = await Deno.readTextFile(
      new URL(`harness-${dialect}/request-failure.ts`, root),
    );
    const helper = codec.split("export function helperFailure(")[1]?.split(
      "\n}\n",
    )[0];
    assert(helper?.includes("helperResultFailure("));
    assert(!includesHelperRecovery(helper));
  }
});
