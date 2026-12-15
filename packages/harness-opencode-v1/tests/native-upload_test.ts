// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uploadSize } from "../native-upload.ts";

Deno.test("native upload sizes use decoded bytes for all padding forms", function testUploadSize() {
  assertEquals(["", "AA==", "AAA=", "AAAA"].map(uploadSize), [0, 1, 2, 3]);
});
