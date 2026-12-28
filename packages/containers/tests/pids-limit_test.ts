// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  containerPidsLimitArgs,
  DEFAULT_CONTAINER_PIDS_LIMIT,
} from "../instance.ts";

Deno.test("DEFAULT_CONTAINER_PIDS_LIMIT raises Podman's default process ceiling to 16384", () => {
  assertEquals(DEFAULT_CONTAINER_PIDS_LIMIT, 16384);
});

Deno.test("containerPidsLimitArgs emits --pids-limit flag pair for default and custom limits", () => {
  assertEquals(containerPidsLimitArgs(), ["--pids-limit", "16384"]);
  assertEquals(containerPidsLimitArgs(32768), ["--pids-limit", "32768"]);
  assertEquals(containerPidsLimitArgs(1), ["--pids-limit", "1"]);
});

Deno.test("containerPidsLimitArgs rejects non-positive or non-integer limits", () => {
  for (
    const invalid of [
      0,
      -1,
      -16384,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]
  ) {
    assertThrows(
      () => containerPidsLimitArgs(invalid),
      RangeError,
      "Container PID limit must be a positive integer",
    );
  }
});
