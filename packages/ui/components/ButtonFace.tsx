// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "@solidjs/web";
import { type ButtonAppearance, buttonClass } from "./button-appearance.ts";
import { nativeAttributes } from "./native-attributes.ts";
import { tooltip } from "./tooltip.ts";

/** Native face shared by actions and forms; the caller still owns activation. */
export default function ButtonFace(
  props: ComponentProps<"button"> & {
    appearance?: ButtonAppearance;
    help?: string;
    class?: string;
  },
) {
  const native = nativeAttributes(() => props, [
    "appearance",
    "help",
    "class",
    "children",
  ]);
  return (
    <button
      {...native.attributes}
      {...tooltip(props.help)}
      ref={[props.ref, native.ref]}
      class={buttonClass(props.class, props.appearance)}
    >
      {props.children}
    </button>
  );
}
