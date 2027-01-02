// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "@solidjs/web";
import { type Element, Show } from "solid-js";
import {
  type ButtonAppearance,
  buttonClass,
  buttonFaceStyle,
} from "./button-appearance.ts";
import { nativeAttributes } from "./native-attributes.ts";
import { tooltip } from "./tooltip.ts";
import { unsettled, type UnsettledPaint } from "./Unsettled.tsx";

/** Native face shared by actions and forms; the caller still owns activation. */
export default function ButtonFace(
  props: ComponentProps<"button"> & {
    appearance?: ButtonAppearance;
    help?: string;
    class?: string;
    unsettled?: UnsettledPaint;
    badge?: Element;
  },
) {
  const native = nativeAttributes(() => props, [
    "appearance",
    "help",
    "class",
    "children",
    "unsettled",
    "badge",
    "style",
    "aria-busy",
  ]);
  const paint = () => unsettled(props.unsettled);
  return (
    <button
      {...native.attributes}
      {...tooltip(props.help)}
      ref={[props.ref, native.ref]}
      class={[
        buttonClass(props.class, props.appearance),
        props.badge !== undefined && props.badge !== false &&
          props.badge !== null
          ? "otk-button-has-badge"
          : undefined,
        paint()?.class,
      ].filter(Boolean).join(" ") || undefined}
      style={buttonFaceStyle(props.style, paint()?.style)}
      aria-busy={props["aria-busy"] ?? paint()?.["aria-busy"]}
    >
      {props.children}
      <Show when={props.badge}>
        {(badge) => (
          <span class="otk-button-badge" aria-hidden="true">{badge()}</span>
        )}
      </Show>
    </button>
  );
}
