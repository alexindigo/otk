// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import { ShieldCheckIcon } from "../../components/ChromeIcons.tsx";
import SelectionContent from "../../components/SelectionContent.tsx";
import { selection } from "../../components/selection.ts";
import Menu from "../../components/surface/Menu.tsx";
import { tooltip } from "../../components/tooltip.ts";
import "./approvals.css" with { type: "text" };

const choices = [
  {
    value: "project",
    label: "Use project setting",
    enabled: null,
    help: "Let the requesting session's project decide.",
  },
  {
    value: "auto",
    label: "Auto-accept",
    enabled: true,
    help: "Allow each pending request once.",
  },
  {
    value: "ask",
    label: "Always ask",
    enabled: false,
    help: "Leave pending requests for you to answer.",
  },
] as const;

export default function PermissionsToggle(props: {
  on: boolean;
  selected: "project" | "auto" | "ask";
  scope: string;
  onChoose(choice: boolean | null): void;
}) {
  const on = () => props.on;
  return (
    <Menu
      label="Session permissions"
      triggerLabel="Auto-approve"
      trigger={<ShieldCheckIcon />}
      triggerClass="otk-auto-approve-toggle otk-icon-button"
      triggerOn={on()}
      tooltip={`Auto-approve is ${
        on() ? "on" : "off"
      }. Choose whether to allow each permission request once for ${props.scope}. Native rules apply first.`}
    >
      <For each={choices}>
        {(choice) => (
          <button
            type="button"
            data-otk-selection="vertical"
            {...tooltip(`${choice.label} - ${choice.help}`)}
            {...selection({
              kind: "pressed",
              selected: props.selected === choice.value,
            })}
            onClick={() => props.onChoose(choice.enabled)}
          >
            <SelectionContent>{choice.label}</SelectionContent>
          </button>
        )}
      </For>
    </Menu>
  );
}
