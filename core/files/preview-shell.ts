// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { staticFile } from "../http/static.ts";

export interface PreviewPayload {
  name: string;
  logicalPath: string;
  rawUrl: string;
  html?: string;
  title?: string;
  theme?: string;
  systemLight?: string;
  error?: string;
  tooLarge?: number;
  sourceFallback?: string;
}

/** Rebase only shell assets, never document-relative images or links. */
export function stampPreviewShell(
  template: string,
  depth: number,
  payload: PreviewPayload,
): string {
  const assets = "../".repeat(depth) + "assets/";
  return template.replaceAll(/(["'])\.\/assets\//g, `$1${assets}`)
    .replace(
      "<head>",
      () =>
        `<head><script id="otk-preview-data" type="application/json">${
          JSON.stringify(payload).replaceAll("<", "\\u003c")
        }</script>`,
    );
}

export async function previewShell(
  staticRoot: string,
  depth: number,
  payload: PreviewPayload,
): Promise<string> {
  const bytes = await staticFile(join(staticRoot, "preview.html"));
  if (!bytes) throw new Error("Preview shell is not built");
  return stampPreviewShell(new TextDecoder().decode(bytes), depth, payload);
}
