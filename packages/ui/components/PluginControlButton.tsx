// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import { clockTitle } from "./Clock.tsx";
import { pluginIcons } from "./ChromeIcons.tsx";
import { fittedActionControl } from "./fitted-action-control.ts";
import {
  pluginControlPresentation,
  type SessionPluginControl,
} from "./plugin-control.ts";
import { toggle } from "./selection.ts";
import { approvalPaint, unsettled } from "./Unsettled.tsx";
import "./PluginControlButton.css" with { type: "text" };

export default function PluginControlButton(
  props: { control: SessionPluginControl },
) {
  const face = () => pluginControlPresentation(props.control, clockTitle);
  const paint = () =>
    unsettled(
      props.control.requested === undefined
        ? undefined
        : approvalPaint(props.control.on, props.control.requested),
    );
  return (
    <span class="otk-plugin-control">
      <ActionButton
        action={fittedActionControl(() => ({
          disabled: !props.control.available,
          run: () => props.control.onChoose(!face().selected),
        }))}
        label={props.control.declaration.label}
        tooltip={face().tooltip}
        selection={toggle({ on: face().selected, class: "otk-icon-button" })}
        busy={props.control.requested !== undefined}
        status="owner-tooltip"
        attributes={{ "data-plugin-status": props.control.status }}
      >
        <span class={paint()?.class} style={paint()?.style}>
          <Show when={pluginIcons[props.control.declaration.icon]}>
            {(icon) => icon()()}
          </Show>
        </span>
        <Show when={face().degraded}>
          <span class="otk-plugin-control-status" aria-hidden="true">!</span>
        </Show>
      </ActionButton>
    </span>
  );
}
