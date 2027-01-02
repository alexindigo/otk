// SPDX-License-Identifier: LGPL-3.0-only
/** The actual parent may introduce its origin once; later messages stay pinned. */
export function previewThemeOrigin(
  pinned: string | undefined,
  origin: string,
  fromParent: boolean,
): string | undefined {
  return fromParent && (pinned === undefined || pinned === origin)
    ? origin
    : undefined;
}
