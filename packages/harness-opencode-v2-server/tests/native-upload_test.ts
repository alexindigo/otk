// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uploadSize } from "../native-upload.ts";

Deno.test("native upload size excludes base64 padding", function testUploadSize() {
  for (const [bytes, encoded] of ["", "YQ==", "YWI=", "YWJj"].entries()) {
    assertEquals(uploadSize(encoded), bytes);
  }
});
