// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import type { ComponentProps } from "@solidjs/web";
import { nativeAttributes } from "./native-attributes.ts";
import { CheckboxMarkIcon } from "./ChromeIcons.tsx";
import "./Checkbox.css" with { type: "text" };

/** Native checked/focus semantics with the same artwork as question choices. */
export default function Checkbox(
  props: ComponentProps<"input"> & { tooltip?: string },
) {
  const native = nativeAttributes(() => props, ["class", "tooltip"]);
  const checked = () => props.checked === true;
  return (
    <span class={["otk-checkbox", { "is-checked": checked() }]}>
      <span class="otk-checkbox-mark-slot" aria-hidden="true">
        <CheckboxMarkIcon checked={checked()} class="otk-checkbox-mark" />
      </span>
      <input
        {...native.attributes}
        {...tooltip(props.tooltip)}
        ref={[props.ref, native.ref]}
        type="checkbox"
        class={["otk-checkbox-input", props.class]}
      />
    </span>
  );
}
