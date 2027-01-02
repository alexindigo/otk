// SPDX-License-Identifier: LGPL-3.0-only
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { resolve } from "node:path";

/** Reusable consumers inherit the toolchain, not the application's HTML entries. */
export function previewHtmlEntries(
  root: string,
): Record<string, string> | undefined {
  const web = resolve(new URL(".", import.meta.url).pathname);
  if (resolve(root) !== web) return;
  return {
    main: resolve(web, "index.html"),
    preview: resolve(web, "preview.html"),
  };
}

// Native Oxc backend, characterized by the real-browser counter spike.
// https://github.com/solidjs/solid-vite-plugin/tree/next#optionscompiler
export default defineConfig({
  root: "web",
  base: "./",
  resolve: {
    alias: {
      "@otk/protocol": new URL("../packages/protocol/mod.ts", import.meta.url)
        .pathname,
      "@otk/client":
        new URL("../packages/client/mod.ts", import.meta.url).pathname,
      "@otk/ui": new URL("../packages/ui/mod.ts", import.meta.url).pathname,
      "@otk/content":
        new URL("../packages/content/mod.ts", import.meta.url).pathname,
      "@otk/json": new URL("../packages/json/mod.ts", import.meta.url).pathname,
    },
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
