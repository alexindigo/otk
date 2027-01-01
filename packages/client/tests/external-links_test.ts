// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  safeBlobUrl,
  safeExternalHref,
  safeLinkDestination,
  safeNewTabHref,
  safeWebOrBlobUrl,
  safeWebUrl,
} from "../external-links.ts";
import { normalizeBase } from "../auth.ts";

Deno.test("safeWebUrl admits canonical absolute http(s) URLs and rejects malformed or non-web inputs", () => {
  assertEquals(safeWebUrl("http://example.test"), "http://example.test/");
  assertEquals(
    safeWebUrl("https://example.test/docs?lang=ja#ja"),
    "https://example.test/docs?lang=ja#ja",
  );
  assertEquals(
    safeWebUrl("HTTPS://EXAMPLE.TEST/Path"),
    "https://example.test/Path",
  );
  assertEquals(
    safeWebUrl("  https://example.test/trimmed  "),
    "https://example.test/trimmed",
  );
  assertEquals(safeWebUrl("http://[::1]:8080/a"), "http://[::1]:8080/a");

  for (
    const invalid of [
      undefined,
      "",
      "   ",
      "https:///foo",
      "https:////foo",
      "http://\\evil.test",
      "http://good.test\\@evil.test",
      "http:foo",
      "https:/foo",
      "http://",
      "https://?a=1",
      "https://#frag",
      "mailto:alice@example.test",
      "blob:https://otk.test/id",
      "atmosphera-keyboard.html#ja",
      "./other.html",
      "../other.html",
      "/weird-path#ja",
      "weird-dest",
      "#ja",
      "?lang=ja",
      "//example.test/page",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "https://example.test/a\nb",
      "https://ex\tample.test",
      "https://example.test/\0",
    ]
  ) {
    assertEquals(safeWebUrl(invalid), undefined, String(invalid));
  }
});

Deno.test("safeExternalHref admits valid http(s) and mailto URLs and rejects malformed mailto/relative/control inputs", () => {
  assertEquals(
    safeExternalHref("https://example.test/docs?lang=ja#ja"),
    "https://example.test/docs?lang=ja#ja",
  );
  assertEquals(
    safeExternalHref("mailto:alice@example.test"),
    "mailto:alice@example.test",
  );
  assertEquals(
    safeExternalHref("MAILTO:alice@example.test?subject=Hello"),
    "mailto:alice@example.test?subject=Hello",
  );
  assertEquals(
    safeExternalHref("mailto:a@b.test,c@d.test"),
    "mailto:a@b.test,c@d.test",
  );

  for (
    const invalid of [
      undefined,
      "",
      "   ",
      "https:///foo",
      "http://\\evil.test",
      "http:foo",
      "mailto:",
      "mailto:   ",
      "mailto:?",
      "mailto:?subject=hi",
      "mailto:alice@example.test#",
      "mailto:alice@example.test?subject=hi#",
      "mailto:not-an-email",
      "mailto://alice@example.test",
      "mailto:a@b.test#frag",
      "mailto:a@b.test,",
      "mailto:a%00@b.test",
      "blob:https://otk.test/550e8400-e29b-41d4-a716-446655440000",
      "atmosphera-keyboard.html#ja",
      "/weird-path#ja",
      "weird-dest",
      "#ja",
      "?lang=ja",
      "//example.test/page",
      "javascript:alert(1)",
      "file:///etc/passwd",
    ]
  ) {
    assertEquals(safeExternalHref(invalid), undefined, String(invalid));
  }
});

Deno.test("safeBlobUrl canonicalizes well-formed browser blob URLs and rejects whitespace, credentials, queries and empty paths", () => {
  assertEquals(
    safeBlobUrl("blob:https://otk.test/550e8400-e29b-41d4-a716-446655440000"),
    "blob:https://otk.test/550e8400-e29b-41d4-a716-446655440000",
  );
  assertEquals(
    safeBlobUrl("blob:HTTPS://OTK.TEST:443/id"),
    "blob:https://otk.test/id",
  );
  assertEquals(
    safeBlobUrl("  BLOB:http://127.0.0.1:8080/abc  "),
    "blob:http://127.0.0.1:8080/abc",
  );

  for (
    const invalid of [
      undefined,
      "",
      "blob:",
      "blob:invalid",
      "blob:   https://otk.test/id",
      "blob:https:///foo",
      "blob:https://otk.test/",
      "blob:https://user:pass@otk.test/id",
      "blob:https://otk.test/id?q=1",
      "blob:https://otk.test/id?",
      "blob:javascript:alert(1)",
      "blob:https://otk.test/id\n",
      "https://otk.test/id",
    ]
  ) {
    assertEquals(safeBlobUrl(invalid), undefined, String(invalid));
  }
});

Deno.test("safeWebOrBlobUrl, safeNewTabHref, and safeLinkDestination enforce their exact admission boundaries", () => {
  const blob = "blob:https://otk.test/550e8400-e29b-41d4-a716-446655440000";
  assertEquals(
    safeWebOrBlobUrl("https://example.test/a.png"),
    "https://example.test/a.png",
  );
  assertEquals(safeWebOrBlobUrl(blob), blob);
  assertEquals(safeWebOrBlobUrl("mailto:alice@example.test"), undefined);
  assertEquals(safeWebOrBlobUrl("https:///foo"), undefined);

  assertEquals(safeNewTabHref(blob), blob);
  assertEquals(
    safeNewTabHref("mailto:alice@example.test"),
    "mailto:alice@example.test",
  );
  assertEquals(safeNewTabHref("#session/local/s1"), undefined);
  assertEquals(safeNewTabHref("/relative"), undefined);

  assertEquals(
    safeLinkDestination("#session/local/s1", false),
    "#session/local/s1",
  );
  assertEquals(safeLinkDestination("#session/local/s1", true), undefined);
  assertEquals(safeLinkDestination("#", false), undefined);
  assertEquals(safeLinkDestination("/relative", false), undefined);
  assertEquals(safeLinkDestination("/relative", true), undefined);
  assertEquals(safeLinkDestination(blob, true), blob);
  assertEquals(safeLinkDestination(blob, false), undefined);
  assertEquals(
    safeLinkDestination("https://example.test/docs", true),
    "https://example.test/docs",
  );
  assertEquals(
    safeLinkDestination("mailto:alice@example.test", false),
    "mailto:alice@example.test",
  );
});

Deno.test("normalizeBase rejects WHATWG special-scheme repair inputs", () => {
  assertEquals(
    normalizeBase("https://example.test/otk///"),
    "https://example.test/otk",
  );
  for (
    const invalid of [
      "https:///foo",
      "http://\\evil.test",
      "http:foo",
      "https://user:pass@example.test",
      "https://example.test?a=1",
      "https://example.test#frag",
    ]
  ) {
    assertThrows(() => normalizeBase(invalid), Error, "HTTP(S) base URL");
  }
});
