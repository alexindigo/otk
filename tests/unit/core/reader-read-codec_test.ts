// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { readerReadCodec } from "../../../core/digest/reader-read-codec.ts";

Deno.test("A10 foreground results keep their contract shape across bounded frames", function foregroundReadFrames() {
  const values = [
    {
      served: true,
      value: {
        items: [{ title: "\u{1F642}".repeat(20_000) }],
        cursor: "older",
      },
    },
    { served: false },
  ] as const;
  for (const value of values) {
    const frames = [...readerReadCodec.chunks(value, 1)];
    assertEquals(frames.length, value.served ? 3 : 1);
    const result = readerReadCodec.create();
    for (const frame of frames) result.append(frame);
    assertEquals(result.finish(), value);
  }
});

Deno.test("readerReadCodec uses replyCredit and binary Uint8Array chunks", function foregroundReadCredit() {
  assertEquals(readerReadCodec.replyCredit, true);
  const frames = [
    ...readerReadCodec.chunks({ served: true, value: { ok: 1 } }, 1),
  ];
  assertEquals(frames.length, 1);
  assertEquals(frames[0] instanceof Uint8Array, true);
});
