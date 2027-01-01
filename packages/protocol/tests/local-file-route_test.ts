// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  decodeLocalFilePathSegments,
  encodeLocalFilePathSegments,
  LOCAL_FILE_QUERY_PARAM,
  LOCAL_FILE_ROUTE,
  MAX_LOCAL_FILE_QUERY_CHARS,
  MAX_PATH_CHARS,
  normalizeLocalFileHash,
  normalizeLocalFileQuery,
  parseLocalFileQueryParam,
} from "../mod.ts";

Deno.test("local-file route constants and query/hash normalizers enforce the canonical contract", () => {
  assertEquals(LOCAL_FILE_ROUTE, "local-file");
  assertEquals(LOCAL_FILE_QUERY_PARAM, "query");
  assertEquals(MAX_LOCAL_FILE_QUERY_CHARS, MAX_PATH_CHARS);

  assertEquals(normalizeLocalFileQuery("?lang=ja"), "lang=ja");
  assertEquals(normalizeLocalFileQuery("raw=1"), "raw=1");
  assertEquals(normalizeLocalFileQuery("?a=1&b=2"), "a=1&b=2");
  for (
    const invalid of [
      undefined,
      "",
      "?",
      "?a=1#b",
      "a=1#b",
      "?a=1\nb",
      "?a=\0",
      "?" + "a".repeat(MAX_LOCAL_FILE_QUERY_CHARS + 1),
    ]
  ) {
    assertEquals(normalizeLocalFileQuery(invalid), undefined, String(invalid));
  }

  assertEquals(parseLocalFileQueryParam("lang=ja"), "lang=ja");
  assertEquals(parseLocalFileQueryParam("raw=1"), "raw=1");
  for (
    const invalid of [
      "",
      "a=1#b",
      "a\0b",
      "a\nb",
      "a".repeat(MAX_LOCAL_FILE_QUERY_CHARS + 1),
    ]
  ) {
    assertEquals(parseLocalFileQueryParam(invalid), undefined, invalid);
  }

  assertEquals(normalizeLocalFileHash("#ja"), "#ja");
  assertEquals(normalizeLocalFileHash("#section-1"), "#section-1");
  for (
    const invalid of [undefined, "", "#", "ja", "#a\nb", "#\0"]
  ) {
    assertEquals(normalizeLocalFileHash(invalid), undefined, String(invalid));
  }
});

Deno.test("local-file path segment encode/decode round-trips valid paths and rejects malformed or unnormalized segments", () => {
  for (
    const path of [
      "/work/page.html",
      "/home/user/Documents/mock #%.HTML",
      "/tmp/dir with spaces/file+1.html",
    ]
  ) {
    const encoded = encodeLocalFilePathSegments(path);
    assertEquals(decodeLocalFilePathSegments(encoded), path, path);
  }
  assertEquals(
    encodeLocalFilePathSegments("/docs/mock #%.HTML"),
    "docs/mock%20%23%25.HTML",
  );

  for (
    const invalid of [
      "",
      "relative/path.html",
      "/",
      "/work/",
      "/work/./a.html",
      "/work/../a.html",
      "/work//a.html",
      "/work/a\0b.html",
      "/work/a\nb.html",
    ]
  ) {
    assertThrows(() => encodeLocalFilePathSegments(invalid), Error, "Invalid");
  }

  // Both literal and percent-encoded dot segments are tested directly here on
  // unnormalized segment strings (WHATWG Request normalizes them before HTTP).
  for (
    const invalid of [
      "",
      ".",
      "..",
      "a/./b",
      "a/../b",
      "%2e",
      "%2e%2e",
      ".%2e",
      "%2e.",
      "a/%2e/b",
      "a/%2e%2e/b",
      "a%2fb",
      "a//b",
      "/a",
      "a/",
      "bad%ZZ.css",
      "%00",
      "a\nb",
      "a/".repeat(MAX_PATH_CHARS) + "x",
    ]
  ) {
    assertEquals(decodeLocalFilePathSegments(invalid), undefined, invalid);
  }
});
