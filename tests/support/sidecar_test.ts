// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch } from "@std/assert";
import { sourceSidecarArgs } from "./sidecar.ts";

Deno.test("only the Docker source sidecar matches production run permissions", () => {
  const runFlags = (container?: boolean) =>
    sourceSidecarArgs(container).filter((arg) => arg.startsWith("--allow-run"));
  assertEquals(runFlags(true), ["--allow-run"]);
  assertEquals(runFlags(false), ["--allow-run=git"]);
  assertEquals(runFlags(), ["--allow-run=git"]);
});

Deno.test("source launchers enable sandboxed plugin Workers", async () => {
  for (const container of [undefined, false, true]) {
    assertEquals(sourceSidecarArgs(container).slice(0, 2), [
      "run",
      "--unstable-worker-options",
    ]);
  }
  const controller = await Deno.readTextFile(
    new URL("../browser/fixtures/protocol.ts", import.meta.url),
  );
  assertMatch(
    controller,
    /const controller = \[\s*"deno",\s*"run",\s*"--unstable-worker-options",/,
  );
});
