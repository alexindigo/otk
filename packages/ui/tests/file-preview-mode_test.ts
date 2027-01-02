// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { MAX_LOCAL_FILE_BYTES, MAX_PREVIEW_TEXT_BYTES } from "@otk/protocol";
import {
  canPreviewFile,
  canPreviewHtml,
  filePreviewOrigin,
  initialFilePreviewMode,
  isHtmlPreviewFile,
} from "../components/file-preview-mode.ts";

Deno.test("preview frame messages use the selected sidecar origin rather than the shell origin", () => {
  assertEquals(
    filePreviewOrigin(
      "https://sidecar.example/api/local-file?session=test",
      "https://shell.example/app/",
    ),
    "https://sidecar.example",
  );
  assertEquals(
    filePreviewOrigin(
      "/api/local-file?session=test",
      "https://shell.example/app/",
    ),
    "https://shell.example",
  );
});

Deno.test("HTML preview classification accepts only complete HTML and HTM extensions", () => {
  for (const path of ["index.html", "/notes/mock.HTM", "test.HTML"]) {
    assertEquals(isHtmlPreviewFile(path), true, path);
    assertEquals(initialFilePreviewMode(path), "preview");
    assertEquals(initialFilePreviewMode(path, { start: 3, end: 5 }), "source");
    assertEquals(canPreviewHtml(path, 0), true);
    assertEquals(canPreviewHtml(path, 0, { start: 3, end: 5 }), false);
  }
  for (const path of ["html", "page.html.txt", "page.xhtml", "code.ts", ""]) {
    assertEquals(isHtmlPreviewFile(path), false, path);
    assertEquals(initialFilePreviewMode(path), "source");
    assertEquals(canPreviewHtml(path, 0), false);
  }
});

Deno.test("renderer-backed preview supports line links, size limits and disabled fallback", () => {
  const renderer = {
    source: "builtin" as const,
    pluginId: "markdown-renderer",
    rendererId: "markdown",
    label: "Markdown",
    supportsLineHighlight: true,
    maxRenderBytes: 2 * 1024 * 1024,
  };
  const line = { start: 42, end: 45 };
  assertEquals(
    initialFilePreviewMode("plan.md", undefined, 10, renderer),
    "preview",
  );
  assertEquals(
    initialFilePreviewMode("plan.md", line, 10, renderer),
    "preview",
  );
  assertEquals(initialFilePreviewMode("plan.md", line, 10), "source");
  assertEquals(
    canPreviewFile("plan.md", renderer.maxRenderBytes + 1, line, renderer),
    false,
  );
  assertEquals(
    canPreviewFile("plan.md", 10, line, {
      ...renderer,
      supportsLineHighlight: false,
    }),
    false,
  );
});

Deno.test("HTML preview eligibility uses the HTTP size limit, not source snippet truncation", () => {
  for (
    const size of [
      MAX_PREVIEW_TEXT_BYTES,
      MAX_PREVIEW_TEXT_BYTES + 1,
      300 * 1024,
      MAX_LOCAL_FILE_BYTES,
    ]
  ) {
    assertEquals(
      initialFilePreviewMode("page.html", undefined, size),
      "preview",
    );
    assertEquals(canPreviewHtml("page.html", size), true);
    const line = { start: 2, end: 2 };
    assertEquals(initialFilePreviewMode("page.html", line, size), "source");
    assertEquals(canPreviewHtml("page.html", size, line), false);
  }
  assertEquals(
    initialFilePreviewMode("page.html", undefined, MAX_LOCAL_FILE_BYTES + 1),
    "source",
  );
  assertEquals(canPreviewHtml("page.html", MAX_LOCAL_FILE_BYTES + 1), false);
});
