// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import PermissionsToggle from "../../../features/prompt/approvals.tsx";
import OwnerIndicator from "../../OwnerIndicator.tsx";
import AgentPicker from "./AgentPicker.tsx";
import EffortControl from "./EffortControl.tsx";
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
}) {
  return (
    <div
      class="otk-prompt-context"
      role="group"
      aria-label="Next message settings"
    >
      <Show when={props.permissions}>
        {(permissions) => <PermissionsToggle {...permissions()} />}
      </Show>
      <PickerSlot kind="mode">
        <ModeControl {...props.mode} />
      </PickerSlot>
      <PickerSlot kind="agent">
        <AgentPicker {...props.agent} />
      </PickerSlot>
      <Show when={props.effort}>
        {(effort) => <EffortControl {...effort()} />}
      </Show>
      <Show when={props.owner}>
        {(owner) => (
          <OwnerIndicator owner={owner()} onOpenDrain={props.onOpenDrain} />
        )}
      </Show>
    </div>
  );
}
