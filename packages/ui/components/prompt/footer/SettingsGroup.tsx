// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, For, Show } from "solid-js";
import PluginControlButton from "../../PluginControlButton.tsx";
import {
  type SessionPluginControl,
  visiblePluginControls,
} from "../../plugin-control.ts";
import PermissionsToggle from "../../../features/prompt/approvals.tsx";
import OwnerIndicator from "../../OwnerIndicator.tsx";
import AgentPicker from "./AgentPicker.tsx";
import EffortControl from "./EffortControl.tsx";
import { composerIconSlotClass } from "./icon-slot.ts";
import ModeControl from "./ModeControl.tsx";
import PickerSlot from "./pickers.tsx";
import "./SettingsGroup.css" with { type: "text" };

export default function SettingsGroup(props: {
  permissions?: ComponentProps<typeof PermissionsToggle>;
  mode: ComponentProps<typeof ModeControl>;
  agent: ComponentProps<typeof AgentPicker>;
  effort?: ComponentProps<typeof EffortControl>;
  owner?: ComponentProps<typeof OwnerIndicator>["owner"];
  onOpenDrain?: ComponentProps<typeof OwnerIndicator>["onOpenDrain"];
  ownerDetails?: ComponentProps<typeof OwnerIndicator>["details"];
  onManageProviders?: ComponentProps<
    typeof OwnerIndicator
  >["onManageProviders"];
  pluginControls?: readonly SessionPluginControl[];
}) {
  return (
    <div
      class="otk-prompt-context"
      role="group"
      aria-label="Next message settings"
    >
      <Show when={props.permissions}>
        {(permissions) => (
          <span class={composerIconSlotClass()}>
            <PermissionsToggle {...permissions()} />
          </span>
        )}
      </Show>
      <PickerSlot kind="mode">
        <ModeControl {...props.mode} />
      </PickerSlot>
      <PickerSlot kind="agent">
        <AgentPicker {...props.agent} />
      </PickerSlot>
      <Show when={props.effort}>
        {(effort) => (
          <PickerSlot kind="effort">
            <EffortControl {...effort()} />
          </PickerSlot>
        )}
      </Show>
      <Show when={props.owner}>
        {(owner) => (
          <span class={composerIconSlotClass()}>
            <OwnerIndicator
              owner={owner()}
              onOpenDrain={props.onOpenDrain}
              details={props.ownerDetails}
              onManageProviders={props.onManageProviders}
            />
          </span>
        )}
      </Show>
      <For
        each={visiblePluginControls(props.pluginControls ?? [])}
        keyed={(item) => `${item.source}:${item.pluginId}:${item.controlId}`}
      >
        {(control) => (
          <span class={composerIconSlotClass("plugin")}>
            <PluginControlButton control={control()} />
          </span>
        )}
      </For>
    </div>
  );
}
