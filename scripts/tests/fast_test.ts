// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  collectLane,
  excluded,
  laneArgs,
  laneEnv,
  laneFiles,
  laneOptions,
  nativeUnitFiles,
  parseShard,
  roots,
  runFastFiles,
  shardFiles,
} from "./fast.ts";
import weights from "./fast-weights.json" with { type: "json" };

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

Deno.test("native unit files are the native exclusions within unit test roots", async () => {
  const expected = excluded["spawns the native harness binary"].filter((path) =>
    path.startsWith("tests/unit/") || /^packages\/[^/]+\/tests\//.test(path)
  ).sort();
  const files = nativeUnitFiles();
  assert(files.length > 0);
  assertEquals(files, expected);
  assertEquals(files, [...files].sort());
  for (const path of files) {
    assert(!path.startsWith("tests/reuse/"), path);
    assert(!path.startsWith("tests/support/"), path);
    assert((await Deno.stat(join(repo, path))).isFile, path);
  }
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

Deno.test("fast lane parses one-based shard specs and rejects invalid specs", () => {
  assertEquals(parseShard("1/1"), { index: 1, count: 1 });
  assertEquals(parseShard("2/3"), { index: 2, count: 3 });
  for (
    const spec of [
      "",
      "1",
      "1/2/3",
      "0/2",
      "1/0",
      "3/2",
      "-1/2",
      "1.5/2",
      "1/2.5",
      "01/2",
      "1/02",
      " 1/2",
      "1/2 ",
      "1e0/2",
      "NaN/2",
      "1/Infinity",
      "1/9007199254740992",
    ]
  ) assertThrows(() => parseShard(spec), Error, "1 <=");
});

Deno.test("fast lane removes shard options before forwarding test arguments", () => {
  assertEquals(laneOptions(["--shard=2/3", "--filter", "example"]), {
    shard: { index: 2, count: 3 },
    extra: ["--filter", "example"],
  });
  assertEquals(laneOptions(["--list", "--shard=1/2"]), {
    shard: { index: 1, count: 2 },
    extra: ["--list"],
  });
  assertEquals(laneOptions(["--filter=example"]), {
    shard: undefined,
    extra: ["--filter=example"],
  });
  assertThrows(() => laneOptions(["--shard=0/2"]), Error, "shard");
});

Deno.test("fast lane consumes the leading deno task separator", () => {
  const { shard, extra } = laneOptions([
    "--",
    "--shard=2/3",
    "--filter",
    "example",
  ]);
  assertEquals(shard, { index: 2, count: 3 });
  assertEquals(extra, ["--filter", "example"]);
  assertEquals(laneArgs(["a_test.ts"], extra).slice(-3), [
    "--filter",
    "example",
    "a_test.ts",
  ]);
  assertEquals(laneOptions(["--", "--filter=example"]), {
    shard: undefined,
    extra: ["--filter=example"],
  });
  assertEquals(laneOptions(["--", "--list", "--shard=1/2"]), {
    shard: { index: 1, count: 2 },
    extra: ["--list"],
  });
});

Deno.test("fast lane shards form a disjoint union of all input files", () => {
  const files = ["f", "b", "e", "a", "d", "c"];
  const weights = { a: 12, b: 7, c: 6, d: 3, e: 2, f: 1 };
  for (const count of [1, 2, 3, 5, 8]) {
    const shards = Array.from(
      { length: count },
      (_, index) => shardFiles(files, weights, index + 1, count),
    );
    const all = shards.flat();
    assertEquals(all.length, files.length);
    assertEquals(new Set(all).size, files.length);
    assertEquals(all.sort(), [...files].sort());
  }
  assertEquals(shardFiles([], {}, 1, 2), []);
});

Deno.test("fast lane balances heavy files onto the lightest shard", () => {
  const weights: Record<string, number> = {
    a: 9,
    b: 8,
    c: 7,
    d: 6,
    e: 5,
    f: 4,
    g: 3,
    h: 2,
  };
  const files = Object.keys(weights);
  const first = shardFiles(files, weights, 1, 2);
  const second = shardFiles(files, weights, 2, 2);
  assertEquals(first, ["a", "d", "e", "h"]);
  assertEquals(second, ["b", "c", "f", "g"]);
  assertEquals(first.reduce((sum, file) => sum + weights[file], 0), 22);
  assertEquals(second.reduce((sum, file) => sum + weights[file], 0), 22);
});

Deno.test("fast lane gives new files the median known weight or one", () => {
  const files = ["a", "b", "c", "new"];
  assertEquals(shardFiles(files, { a: 10, b: 8, c: 2 }, 1, 2), ["a", "c"]);
  assertEquals(shardFiles(files, { a: 10, b: 8, c: 2 }, 2, 2), ["b", "new"]);
  // The even median includes measurements for files outside this selection.
  const even = { a: 10, b: 8, c: 2, d: 4, zero: 0, other: 100 };
  const evenFiles = [...files, "d", "zero"];
  assertEquals(shardFiles(evenFiles, even, 1, 2), ["a", "c", "d"]);
  assertEquals(shardFiles(evenFiles, even, 2, 2), ["b", "new", "zero"]);
  assertEquals(shardFiles(files, {}, 1, 2), ["a", "c"]);
  assertEquals(shardFiles(files, {}, 2, 2), ["b", "new"]);
});

Deno.test("fast lane shard order is deterministic and does not mutate inputs", () => {
  const files = Object.freeze(["d", "b", "c", "a"]);
  const weights = Object.freeze({ d: 3, b: 3, c: 3, a: 3 });
  assertEquals(shardFiles(files, weights, 1, 2), ["a", "c"]);
  assertEquals(shardFiles([...files].reverse(), weights, 1, 2), ["a", "c"]);
  assertEquals(shardFiles(files, { a: 3, c: 3, b: 3, d: 3 }, 2, 2), [
    "b",
    "d",
  ]);
  assertEquals(files, ["d", "b", "c", "a"]);
  assertEquals(weights, { d: 3, b: 3, c: 3, a: 3 });
  assertEquals(shardFiles(files, { a: 0, b: 0, c: 0, d: 0 }, 1, 2), [
    "a",
    "b",
    "c",
    "d",
  ]);
});

Deno.test("fast lane rejects invalid numeric shard bounds", () => {
  for (
    const [index, count] of [
      [0, 2],
      [1, 0],
      [-1, 2],
      [3, 2],
      [1.5, 2],
      [1, 2.5],
      [NaN, 2],
      [1, Infinity],
      [1, Number.MAX_SAFE_INTEGER + 1],
    ]
  ) {
    assertThrows(() => shardFiles([], {}, index, count), Error, "Shard bounds");
  }
});

Deno.test("fast lane weights name existing lane files and finite seconds", async () => {
  const paths = Object.keys(weights);
  assert(paths.length > 0);
  assertEquals(paths, [...paths].sort());
  assertEquals(laneFiles(paths), paths);
  for (const [path, seconds] of Object.entries(weights)) {
    assert(!path.includes("\\") && !path.startsWith("/"), path);
    assert(
      !path.split("/").some((part) => ["", ".", ".."].includes(part)),
      path,
    );
    assert((await Deno.stat(join(repo, path))).isFile, path);
    assert(typeof seconds === "number" && Number.isFinite(seconds), path);
    assert(seconds >= 0, path);
  }
});

function bytesStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function sinkStream(): WritableStream<Uint8Array> {
  return new WritableStream({ write() {} });
}

Deno.test("fast lane skips spawning deno test for an empty shard", async () => {
  let spawned = false;
  const code = await runFastFiles([], {
    repo,
    spawn() {
      spawned = true;
      throw new Error("should not spawn on empty shard");
    },
  });
  assertEquals(code, 0);
  assertEquals(spawned, false);
});

Deno.test("fast lane fails when deno prints an uncaught worker error despite exit 0", async () => {
  const clean = await runFastFiles(["a_test.ts"], {
    repo,
    stdout: sinkStream(),
    stderr: sinkStream(),
    spawn: () => ({
      status: Promise.resolve({ code: 0 }),
      stdout: bytesStream("ok | 1 passed | 0 failed\n"),
      stderr: bytesStream(""),
    }),
  });
  assertEquals(clean, 0);

  const uncaught = await runFastFiles(["a_test.ts"], {
    repo,
    stdout: sinkStream(),
    stderr: sinkStream(),
    spawn: () => ({
      status: Promise.resolve({ code: 0 }),
      stdout: bytesStream("ok | 1 passed | 0 failed\n"),
      stderr: bytesStream('error: Uncaught (in worker "x") Boom\n'),
    }),
  });
  assertEquals(uncaught, 1);
});
