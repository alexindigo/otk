// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "@solidjs/web";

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

/** Paint borrows the native face without discarding caller-owned inline styles. */
export function buttonFaceStyle(
  style: ComponentProps<"button">["style"],
  paint?: Record<string, string>,
): ComponentProps<"button">["style"] {
  if (!paint) return style;
  return typeof style === "string"
    ? `${style};${
      Object.entries(paint).map(([key, value]) => `${key}:${value}`).join(";")
    }`
    : { ...style, ...paint };
}
