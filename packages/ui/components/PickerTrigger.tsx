// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import ControlValue from "./ControlValue.tsx";
import { unsettled, type UnsettledPaint } from "./Unsettled.tsx";

type PickerTriggerProps =
  | { kind: "list"; children: Element }
  | { kind: "menu"; leading: Element; label: string }
  | {
    kind: "static";
    label: string;
    value: string;
    describedBy?: string;
    unsettled?: UnsettledPaint;
  };

/** Trigger content only; the surface owns disclosure and the form owns its value. */
export default function PickerTrigger(props: PickerTriggerProps): Element {
  if (props.kind === "static") {
    // Keep the read-only value keyboard-readable and selectable as native text.
    const paint = () => unsettled(props.unsettled, "otk-select-value");
    return (
      <input
        class={paint()?.class}
        style={paint()?.style}
        aria-busy={paint()?.["aria-busy"]}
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
