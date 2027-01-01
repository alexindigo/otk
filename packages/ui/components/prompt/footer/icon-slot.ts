// SPDX-License-Identifier: LGPL-3.0-only
export function composerIconSlotClass(kind?: "internal" | "plugin"): string {
  return kind === "plugin"
    ? "otk-composer-icon-slot otk-composer-plugin-slot"
    : "otk-composer-icon-slot";
}
