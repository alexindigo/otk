// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "solid-js";
import { SurfaceDisclosure } from "../../Disclosure.tsx";

export default function TerminalControl(props: {
  present: boolean;
  expanded: boolean;
  target?: string;
  disabled: boolean;
  pending: boolean;
  hint?: string;
  focused(): boolean;
  onToggle: ComponentProps<typeof SurfaceDisclosure>["port"]["setExpanded"];
}) {
  return (
    <SurfaceDisclosure
      mode="terminal"
      face="visibility"
      preservePointerFocus={props.focused}
      class="otk-icon-button"
      highlighted={props.present}
      label={props.expanded ? "Hide terminal" : "Open terminal"}
      hint={props.hint}
      port={{
        get expanded() {
          return props.expanded;
        },
        get target() {
          return props.target;
        },
        get disabled() {
          return props.disabled;
        },
        get pending() {
          return props.pending;
        },
        setExpanded: props.onToggle,
      }}
    />
  );
}
