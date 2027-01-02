// SPDX-License-Identifier: LGPL-3.0-only
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Reusable consumers inherit the toolchain, not the application's HTML entries. */
export function previewHtmlEntries(
  root: string,
  webUrl = new URL(".", import.meta.url),
): Record<string, string> | undefined {
  const web = resolve(fileURLToPath(webUrl));
  if (resolve(root) !== web) return;
  return {
    main: fileURLToPath(new URL("index.html", webUrl)),
    preview: fileURLToPath(new URL("preview.html", webUrl)),
  };
}
/** Keep the declared package URLs explicit and decode every alias at one boundary. */
export function decodeFileAliases(
  aliases: Record<string, URL>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(aliases).map(([name, url]) => [name, fileURLToPath(url)]),
  );
}

// Native Oxc backend, characterized by the real-browser counter spike.
// https://github.com/solidjs/solid-vite-plugin/tree/next#optionscompiler
export default defineConfig({
  root: "web",
  base: "./",
  resolve: {
    alias: decodeFileAliases({
      "@otk/protocol": new URL("../packages/protocol/mod.ts", import.meta.url),
      "@otk/client": new URL("../packages/client/mod.ts", import.meta.url),
      "@otk/ui": new URL("../packages/ui/mod.ts", import.meta.url),
      "@otk/content": new URL("../packages/content/mod.ts", import.meta.url),
      "@otk/json": new URL("../packages/json/mod.ts", import.meta.url),
    }),
  },
  plugins: [
    solid({ compiler: "native", hot: false, solid: { delegateEvents: false } }),
    {
      name: "otk-preview-entry",
      config(config) {
        const input = previewHtmlEntries(config.root ?? "web");
        return input ? { build: { rollupOptions: { input } } } : undefined;
      },
    },
  ],
  worker: { format: "es" },
  build: {
    outDir: "dist",
  },
});
