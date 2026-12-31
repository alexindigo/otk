// SPDX-License-Identifier: LGPL-3.0-only
/** Shared source-coordinate and bounded-publication unit, in source rows. */
export const HIGHLIGHT_GROUP_ROWS = 32;
/** Individual lines above this bound bypass the native grammar engine. */
export const HIGHLIGHT_MAX_LINE_CHARS = 8192;
export function isOverlongHighlightLine(length: number): boolean {
  return length > HIGHLIGHT_MAX_LINE_CHARS;
}
/** These are explicit plain-source modes, never language auto-detection. */
export const plainLanguage = (lang?: string) =>
  !lang || ["text", "txt", "plaintext"].includes(lang);
