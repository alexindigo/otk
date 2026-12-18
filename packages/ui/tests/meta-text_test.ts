// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { elapsed, tokenCount } from "@otk/client";
import {
  metaTextString,
  metaTextTime,
  metaTextToken,
} from "../components/meta-text.ts";

Deno.test("meta-text classifiers narrow strings, token counts, and time text disjointly", () => {
  const token = tokenCount(1500);
  const time = elapsed(4000);
  assertEquals(metaTextString("2 calls"), "2 calls");
  assertEquals(metaTextToken("2 calls"), undefined);
  assertEquals(metaTextTime("2 calls"), undefined);

  assertEquals(metaTextString(token), undefined);
  assertEquals(metaTextToken(token), token);
  assertEquals(metaTextTime(token), undefined);

  assertEquals(metaTextString(time), undefined);
  assertEquals(metaTextToken(time), undefined);
  assertEquals(metaTextTime(time), time);
});
