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
import { approvalPaint } from "./Unsettled.tsx";
import "./PluginControlButton.css" with { type: "text" };

export default function PluginControlButton(
  props: { control: SessionPluginControl },
) {
  const face = () => pluginControlPresentation(props.control, clockTitle);
  const paint = () =>
    props.control.requested === undefined
      ? undefined
      : approvalPaint(props.control.on, props.control.requested);
  return (
    <ActionButton
      action={fittedActionControl(() => ({
        disabled: !props.control.available,
        run: () => props.control.onChoose(!face().selected),
      }))}
      label={props.control.declaration.label}
      tooltip={face().tooltip}
      selection={toggle({
        on: face().selected,
        class: "otk-icon-button otk-plugin-control",
      })}
      unsettled={paint()}
      busy={props.control.requested !== undefined}
      status="owner-tooltip"
      attributes={{ "data-plugin-status": props.control.status }}
    >
      <Show when={pluginIcons[props.control.declaration.icon]}>
        {(icon) => icon()()}
      </Show>
      <Show when={face().degraded}>
        <span class="otk-plugin-control-status" aria-hidden="true">!</span>
      </Show>
    </ActionButton>
  );
}
