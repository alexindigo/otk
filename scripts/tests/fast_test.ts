// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  collectLane,
  excluded,
  laneArgs,
  laneEnv,
  laneFiles,
  roots,
} from "./fast.ts";

const repo = fromFileUrl(new URL("../../", import.meta.url));

Deno.test("fast lane selects tests and stories under its roots only", () => {
  assertEquals(
    laneFiles([
      "tests/unit/b_test.ts",
      "tests/story/client/send.story.ts",
      "tests/story/kit/kit_test.ts",
      "packages/ui/tests/a_test.tsx",
      "packages/ui/tests/helper.ts",
      "tests/integration/native_test.ts",
      "tests/browser/behavior/x.spec.ts",
      "tests/docker/native-docker_test.ts",
      "packages/x/node_modules/y/z_test.ts",
      "tests/unit/core/terminals/binary_test.ts",
    ]),
    [
      "packages/ui/tests/a_test.tsx",
      "tests/story/client/send.story.ts",
      "tests/story/kit/kit_test.ts",
      "tests/unit/b_test.ts",
    ],
  );
});

Deno.test("fast lane exclusions name existing files under its roots", async () => {
  const all = Object.values(excluded).flat();
  assertEquals(new Set(all).size, all.length, "an exclusion is listed twice");
  for (const path of all) {
    assert(roots.some((root) => path.startsWith(`${root}/`)), path);
    assert((await Deno.stat(join(repo, path))).isFile, path);
  }
  const lane = await collectLane(repo);
  assert(lane.length > 0);
  assert(!lane.some((path) => all.includes(path)));
  assert(lane.includes("scripts/tests/fast_test.ts"));
});

Deno.test("fast lane runs without test or browser settings", () => {
  const caller: Record<string, string> = {
    HOME: "/home/u",
    PATH: "/bin",
    TMPDIR: "/w/tmp",
    OTK_TEST_VERSION: "2.5.1",
    PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
  };
  assertEquals(laneEnv((name) => caller[name]), {
    HOME: "/home/u",
    PATH: "/bin",
    TMPDIR: "/w/tmp",
  });
  const args = laneArgs(["a_test.ts"], ["--filter", "x"]);
  assertEquals(args[0], "test");
  assert(!args.some((arg) => arg === "-A" || arg === "--allow-all"));
  assertEquals(args.slice(-3), ["--filter", "x", "a_test.ts"]);
});
