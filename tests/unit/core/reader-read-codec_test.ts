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

Deno.test("A10 transport bounds frames and roundtrips multibyte payload and metadata", function metadataFrames() {
  const value = {
    served: true as const,
    value: {
      page: { items: [], next: "\u00e9".repeat(70_000) },
      metadata: { boundaries: [] },
    },
  };
  const builder = readerReadCodec.create();
  for (const chunk of readerReadCodec.chunks(value, 1)) {
    assertEquals(chunk.length <= 43692, true);
    builder.append(chunk);
  }
  assertEquals(builder.finish(), value);
});
