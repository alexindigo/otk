// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { parseLineHash, selectLineTarget } from "./line-highlight.ts";
import { stampPreviewShell } from "../../../core/files/preview-shell.ts";
import { parseJson } from "@otk/json";
import { previewThemeOrigin } from "./channel.ts";

Deno.test("preview origin handshake accepts only the actual parent and then pins its origin", () => {
  const shell = "https://shell.example", other = "https://other.example";
  assertEquals(previewThemeOrigin(undefined, shell, false), undefined);
  const pinned = previewThemeOrigin(undefined, shell, true);
  assertEquals(pinned, shell);
  assertEquals(previewThemeOrigin(pinned, shell, true), shell);
  assertEquals(previewThemeOrigin(pinned, other, true), undefined);
  assertEquals(previewThemeOrigin(pinned, shell, false), undefined);
});

Deno.test("line selection uses smallest enclosing blocks, intersecting range and blank-line predecessor", () => {
  const list = { start: 0, end: 9 },
    first = { start: 1, end: 4 },
    second = { start: 5, end: 8 };
  assertEquals(selectLineTarget([list, first, second], 3, 3), [first]);
  assertEquals(selectLineTarget([list, first, second], 3, 7), [first, second]);
  assertEquals(selectLineTarget([first, second], 5, 5), [first]);
  assertEquals(selectLineTarget([], 5, 5), []);
  assertEquals(parseLineHash("#L10-L12"), { start: 10, end: 12 });
  assertEquals(parseLineHash("#L10"), { start: 10, end: 10 });
  for (const hash of ["#L0", "#L12-L10", "#heading", "#LInfinity"]) {
    assertEquals(parseLineHash(hash), undefined);
  }
});
Deno.test("preview shell preserves replacement metacharacters in inert payloads", () => {
  const payload = {
    name: "file.md",
    logicalPath: "/work/file.md",
    rawUrl: "?raw=1",
    html: "<p>$& $' $` $1 </script></p>",
  };
  const shell = stampPreviewShell(
    "<html><head></head><body></body></html>",
    2,
    payload,
  );
  const json =
    /<script id="otk-preview-data" type="application\/json">([\s\S]*?)<\/script>/
      .exec(shell)![1];
  assertEquals(parseJson(json), payload);
});
Deno.test("preview shell rebases assets without a base element and serializes inert JSON", () => {
  const stamped = stampPreviewShell(
    '<html><head><script src="./assets/a.js"></script><link href="./assets/a.css"></head></html>',
    6,
    {
      name: "file.md",
      logicalPath: "/work/file.md",
      rawUrl: "?raw=1",
      html: '</script><img src="./relative.png">',
    },
  );
  assertEquals(stamped.includes("<base"), false);
  assertEquals(stamped.includes('src="../../../../../../assets/a.js"'), true);
  assertEquals(stamped.includes("\\u003c/script>"), true);
  assertEquals(stamped.includes('<img src="./relative.png">'), false);
});
