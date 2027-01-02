// SPDX-License-Identifier: LGPL-3.0-only
import {
  type EffectiveFileRenderer,
  MAX_LOCAL_FILE_BYTES,
} from "@otk/protocol";

/** Only the selected preview document's origin can exchange frame messages. */
export function filePreviewOrigin(url: string, base: string): string {
  return new URL(url, base).origin;
}

/** Kept browser-free so file classification and initial mode share unit coverage. */
export function isHtmlPreviewFile(nameOrPath: string): boolean {
  return /\.(?:html?)$/i.test(nameOrPath);
}

export function initialFilePreviewMode(
  nameOrPath: string,
  line?: { start: number; end: number },
  size = 0,
  renderer?: EffectiveFileRenderer,
): "preview" | "source" {
  return canPreviewFile(nameOrPath, size, line, renderer)
    ? "preview"
    : "source";
}

export function canPreviewFile(
  nameOrPath: string,
  size: number,
  line?: { start: number; end: number },
  renderer?: EffectiveFileRenderer,
): boolean {
  return isHtmlPreviewFile(nameOrPath)
    ? size <= MAX_LOCAL_FILE_BYTES && !line
    : !!renderer && size <= renderer.maxRenderBytes &&
      (!line || renderer.supportsLineHighlight);
}
export const canPreviewHtml = canPreviewFile;
