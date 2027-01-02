// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { previewHtmlEntries } from "./vite.config.ts";

Deno.test("application preview entry is not inherited by independent consumer roots", () => {
  const web = new URL(".", import.meta.url).pathname;
  assertEquals(previewHtmlEntries(web), {
    main: new URL("./index.html", import.meta.url).pathname,
    preview: new URL("./preview.html", import.meta.url).pathname,
  });
  assertEquals(
    previewHtmlEntries(
      new URL("../tests/support/theme-consumer/", import.meta.url).pathname,
    ),
    undefined,
  );
});
