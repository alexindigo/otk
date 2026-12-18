// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  PRE_READY_UNSEEN_LIMIT,
  splitRestoreUnseenBatch,
} from "../../../core/service.ts";

Deno.test("splitRestoreUnseenBatch keeps small sets pre-ready and defers overflow past the cap", () => {
  assertEquals(splitRestoreUnseenBatch(["a", "b"], 4), {
    immediate: ["a", "b"],
    deferred: [],
  });
  const many = Array.from({ length: 10 }, (_, i) => `s${i}`);
  assertEquals(splitRestoreUnseenBatch(many, 4), {
    immediate: ["s0", "s1", "s2", "s3"],
    deferred: ["s4", "s5", "s6", "s7", "s8", "s9"],
  });
  assertEquals(PRE_READY_UNSEEN_LIMIT, 256);
});
