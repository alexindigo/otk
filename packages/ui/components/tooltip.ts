// SPDX-License-Identifier: LGPL-3.0-only

/** Bind an action's help without changing its name, focus or activation. */
export function tooltip(text?: string, preview = false) {
  return {
    "aria-description": text,
    "data-otk-tooltip": text ? (preview ? "preview" : "action") : undefined,
  } as const;
}
