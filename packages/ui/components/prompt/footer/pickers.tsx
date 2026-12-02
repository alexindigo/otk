// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import "./pickers.css" with { type: "text" };

/** The agent slot yields first when the settings group runs out of room. */
export default function PickerSlot(props: {
  kind: "mode" | "agent";
  children: Element;
}) {
  return (
    <div
      class={props.kind === "mode"
        ? "otk-composer-mode-slot"
        : "otk-composer-agent-slot"}
    >
      {props.children}
    </div>
  );
}
