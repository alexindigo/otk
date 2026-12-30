// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { readNativeFileMention } from "../native-file-mention.ts";

Deno.test("native file mentions preserve valid UTF-16 ranges and ignore missing or malformed metadata", () => {
  const mention = { start: 3, end: 6, text: "@😀" };
  assertEquals(
    readNativeFileMention({ mention: { ...mention, extra: true } }),
    mention,
  );
  assertEquals(readNativeFileMention({}), undefined);
  for (
    const value of [
      null,
      "tag",
      [],
      {},
      { start: 0, end: 1 },
      { start: -1, end: 1, text: "@x" },
      { start: 0.5, end: 2.5, text: "@x" },
      { start: 0, end: Infinity, text: "@x" },
      { start: 2, end: 2, text: "" },
      { start: 0, end: 3, text: "@x" },
    ]
  ) {
    assertEquals(readNativeFileMention({ mention: value }), undefined);
  }
});
