// SPDX-License-Identifier: LGPL-3.0-only
import { MAX_LOCAL_FILE_BYTES } from "@otk/protocol";

/** Kept browser-free so file classification and initial mode share unit coverage. */
export function isHtmlPreviewFile(nameOrPath: string): boolean {
  return /\.(?:html?)$/i.test(nameOrPath);
}

export function initialFilePreviewMode(
  nameOrPath: string,
  line?: { start: number; end: number },
  size = 0,
): "preview" | "source" {
  return canPreviewHtml(nameOrPath, size, line) ? "preview" : "source";
}

export function canPreviewHtml(
  nameOrPath: string,
  size: number,
  line?: { start: number; end: number },
): boolean {
  return isHtmlPreviewFile(nameOrPath) && size <= MAX_LOCAL_FILE_BYTES && !line;
}
