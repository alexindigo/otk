// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { resultFileLanguage } from "../result-file-language.ts";

Deno.test("V1 language facts follow the native filename extension", function testResultFileLanguage() {
  assertEquals(resultFileLanguage("/project/file.py"), "python");
  assertEquals(resultFileLanguage("project\\file.cjs"), "js");
  assertEquals(resultFileLanguage("/project/.env"), undefined);
  assertEquals(resultFileLanguage("/project/notes.txt"), "txt");
});
