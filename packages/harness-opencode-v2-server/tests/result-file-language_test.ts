// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { resultFileLanguage } from "../result-file-language.ts";

Deno.test("native file-result language follows the exact reported filename", function characterizeResultLanguage() {
  assertEquals(resultFileLanguage("/repo/main.py"), "python");
  assertEquals(resultFileLanguage("C:\\repo\\script.cjs"), "js");
  assertEquals(resultFileLanguage("/repo/source.ts/"), "ts");
  assertEquals(resultFileLanguage("/repo/.gitignore"), undefined);
  assertEquals(resultFileLanguage("/repo/Makefile"), undefined);
});
