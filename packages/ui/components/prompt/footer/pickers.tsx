// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import "./pickers.css" with { type: "text" };

/** The agent slot yields first when the settings group runs out of room. */
export default function PickerSlot(props: {
  kind: "mode" | "agent" | "effort";
  children: Element;
}) {
  return (
    <div class={`otk-composer-${props.kind}-slot`}>
      {props.children}
    </div>
  );
}
