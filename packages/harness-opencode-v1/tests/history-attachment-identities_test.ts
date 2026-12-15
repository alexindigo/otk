// SPDX-License-Identifier: LGPL-3.0-only
import { assertStrictEquals, assertThrows } from "@std/assert";
import { exactHistoryAttachments } from "../history.ts";

Deno.test("V1 recalls only complete ordered attachment batches", function testExactHistoryAttachments() {
  const refs = [
    { messageID: "one", partID: "first" },
    { messageID: "two", partID: "second" },
  ];
  const items = refs.map(function attachment(ref) {
    return {
      ref,
      part: {
        kind: "file" as const,
        source: "upload" as const,
        name: ref.partID,
        mime: "image/png",
        dataBase64: "AA==",
      },
    };
  });
  assertStrictEquals(exactHistoryAttachments(refs, items), items);
  for (
    const wrong of [items.slice(1), items.toReversed(), [...items, items[0]]]
  ) {
    assertThrows(
      () => exactHistoryAttachments(refs, wrong),
      Error,
      "Recalled attachment identities changed",
    );
  }
});
