// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  initialFilePreviewMode,
  isHtmlPreviewFile,
} from "../components/file-preview-mode.ts";

Deno.test("HTML preview classification accepts only complete HTML and HTM extensions", () => {
  for (const path of ["index.html", "/notes/mock.HTM", "test.HTML"]) {
    assertEquals(isHtmlPreviewFile(path), true, path);
    assertEquals(initialFilePreviewMode(path), "preview");
    assertEquals(initialFilePreviewMode(path, { start: 3, end: 5 }), "source");
    assertEquals(initialFilePreviewMode(path, undefined, false), "preview");
    assertEquals(initialFilePreviewMode(path, undefined, true), "source");
    assertEquals(
      initialFilePreviewMode(path, { start: 3, end: 5 }, true),
      "source",
    );
  }
  for (const path of ["html", "page.html.txt", "page.xhtml", "code.ts", ""]) {
    assertEquals(isHtmlPreviewFile(path), false, path);
    assertEquals(initialFilePreviewMode(path), "source");
  }
});
