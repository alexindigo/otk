// SPDX-License-Identifier: LGPL-3.0-only
/** Kept browser-free so file classification and initial mode share unit coverage. */
export function isHtmlPreviewFile(nameOrPath: string): boolean {
  return /\.(?:html?)$/i.test(nameOrPath);
}

export function initialFilePreviewMode(
  nameOrPath: string,
  line?: { start: number; end: number },
  truncated = false,
): "preview" | "source" {
  return isHtmlPreviewFile(nameOrPath) && !line && !truncated
    ? "preview"
    : "source";
}
