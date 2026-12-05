// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import ControlValue from "./ControlValue.tsx";

type PickerTriggerProps =
  | { kind: "list"; children: Element }
  | { kind: "menu"; leading: Element; label: string }
  | {
    kind: "static";
    label: string;
    value: string;
    describedBy?: string;
  };

/** Trigger content only; the surface owns disclosure and the form owns its value. */
export default function PickerTrigger(props: PickerTriggerProps): Element {
  if (props.kind === "static") {
    // Keep the read-only value keyboard-readable and selectable as native text.
    return (
      <input
        class="otk-select-value"
        readonly
        value={props.value}
        aria-label={props.label}
        aria-describedby={props.describedBy}
      />
    );
  }
  if (props.kind === "menu") {
    return (
      <>
        {props.leading}
        <span class="otk-control-label">{props.label}</span>
      </>
    );
  }
  return (
    <ControlValue accessory={<ChevronDownIcon />}>
      {props.children}
    </ControlValue>
  );
}
