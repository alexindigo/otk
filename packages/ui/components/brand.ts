// SPDX-License-Identifier: LGPL-3.0-only
export const otkMark = {
  // Keep density selection demand-driven instead of pre-caching inline variants.
  16: new URL("../assets/otk-mark-16.png?no-inline", import.meta.url),
  32: new URL("../assets/otk-mark-32.png?no-inline", import.meta.url),
  48: new URL("../assets/otk-mark-48.png?no-inline", import.meta.url),
  64: new URL("../assets/otk-mark-64.png", import.meta.url),
};

/** Density variants for the 16-unit workspace identity. */
export function otkMarkSrcset(sources = otkMark): string {
  return `${sources[16].href} 1x, ${sources[32].href} 2x, ${
    sources[48].href
  } 3x`;
}
