// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { clockReadCodec } from "../clock-reads.ts";

Deno.test("the legacy message clock codec preserves the scalar result", function testClockReadCodec() {
  const codec = clockReadCodec.create();
  for (const part of clockReadCodec.chunks({ lastOutput: 8 }, 1)) {
    codec.append(part);
  }
  assertEquals(codec.finish(), { lastOutput: 8 });
});
