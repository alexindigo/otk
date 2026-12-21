// SPDX-License-Identifier: LGPL-3.0-only
export type ButtonAppearance = "primary" | "cta-label" | "danger-primary";

export function buttonClass(value?: string, appearance?: ButtonAppearance) {
  if (!appearance) return value;
  const paint = appearance === "danger-primary"
    ? "otk-confirm-danger"
    : appearance === "primary"
    ? "otk-primary otk-cta-label"
    : "otk-cta-label";
  return value ? `${value} ${paint}` : paint;
}
