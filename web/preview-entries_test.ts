// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { decodeFileAliases, previewHtmlEntries } from "./vite.config.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, sep } from "node:path";

Deno.test("application preview entry is not inherited by independent consumer roots", () => {
  const web = fileURLToPath(new URL(".", import.meta.url));
  assertEquals(previewHtmlEntries(web), {
    main: fileURLToPath(new URL("./index.html", import.meta.url)),
    preview: fileURLToPath(new URL("./preview.html", import.meta.url)),
  });
  assertEquals(
    previewHtmlEntries(
      fileURLToPath(
        new URL("../tests/support/theme-consumer/", import.meta.url),
      ),
    ),
    undefined,
  );
});
Deno.test("application preview entries decode file URLs for checkouts containing spaces", () => {
  const web = resolve("checkout with spaces", "web");
  const url = pathToFileURL(web + sep);
  assertEquals(url.href.includes("%20"), true);
  assertEquals(previewHtmlEntries(web, url), {
    main: resolve(web, "index.html"),
    preview: resolve(web, "preview.html"),
  });
});
Deno.test("package alias decoding preserves literal spaces in checkout paths", () => {
  const entry = resolve("checkout with spaces", "packages", "ui", "mod.ts");
  assertEquals(decodeFileAliases({ "@otk/ui": pathToFileURL(entry) }), {
    "@otk/ui": entry,
  });
});
