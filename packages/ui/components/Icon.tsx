// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { iconClass } from "./icon-size.ts";

export type IconSize = "chrome" | "compact" | "inherit";
export type IconProps = { class?: string; size?: IconSize };

/** Shared artwork size, geometry and accessibility; consumers own path data. */
export default function Icon(
  props: IconProps & { children: Element; label?: string },
): Element {
  return (
    <svg
      class={iconClass(props.size, props.class)}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
    >
      {props.children}
    </svg>
  );
}
