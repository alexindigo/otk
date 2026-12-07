// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { concat, SshReader, sshString, uint32 } from "../wire.ts";

Deno.test("SSH wire fields are big-endian, delimited and bounds-checked", () => {
  const bytes = Uint8Array.of(1, 2, 3);
  assertEquals(sshString(bytes), Uint8Array.of(0, 0, 0, 3, 1, 2, 3));
  assertEquals(uint32(0xfedcba98), Uint8Array.of(0xfe, 0xdc, 0xba, 0x98));
  for (const invalid of [-1, 0.5, 2 ** 32, NaN]) {
    assertThrows(() => uint32(invalid));
  }
  const reader = new SshReader(concat(uint32(0xfedcba98), sshString(bytes)));
  assertEquals(reader.uint32(), 0xfedcba98);
  assertThrows(() => reader.finish());
  assertEquals(reader.string(), bytes);
  reader.finish();
  assertThrows(() => reader.uint32());
  assertThrows(() => new SshReader(uint32(0xffff_ffff)).string());
});
