// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import { ShieldCheckIcon } from "../../components/ChromeIcons.tsx";
import SelectionContent from "../../components/SelectionContent.tsx";
import { selection } from "../../components/selection.ts";
import Menu from "../../components/surface/Menu.tsx";
import { useMenuItem } from "../../components/surface/menu-registry.ts";
import { tooltip } from "../../components/tooltip.ts";
import { approvalPaint } from "../../components/Unsettled.tsx";
export { approvalPaint } from "../../components/Unsettled.tsx";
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
  selected: boolean | null;
  requested?: { choice: boolean | null; on: boolean };
  scope: string;
  ready?: boolean;
  unresolved?: string;
  readOnly?: boolean;
  onChoose(choice: boolean | null): void;
}) {
  const on = () => props.ready === false ? undefined : props.on;
  const paint = () =>
    props.requested && approvalPaint(props.on, props.requested.on);
  return (
    <Menu
      label="Session permissions"
      triggerLabel="Auto-approve"
      trigger={<ShieldCheckIcon />}
      triggerClass="otk-auto-approve-toggle otk-icon-button"
      triggerOn={on()}
      triggerUnsettled={paint()}
      tooltip={[
        props.unresolved ?? `Auto-approve is ${props.on ? "on" : "off"}.`,
        props.readOnly
          ? "Session creation has already started."
          : `Choose whether to allow each permission request once for ${props.scope}.`,
        "Native rules apply first.",
      ].join(" ")}
    >
      <For each={choices}>
        {(choice) => {
          const item = useMenuItem({
            label: () => choice.label,
            available: () => !props.readOnly,
          });
          return (
            <button
              type="button"
              ref={item?.ref}
              role={item?.role}
              tabindex={item?.tabIndex()}
              disabled={props.readOnly}
              data-otk-selection="vertical"
              {...tooltip(`${choice.label} - ${choice.help}`)}
              {...selection({
                class: item?.class,
                kind: "pressed",
                selected: (props.requested
                  ? props.requested.choice
                  : props.selected) ===
                  choice.enabled,
              })}
              aria-busy={props.requested?.choice === choice.enabled
                ? "true"
                : undefined}
              onClick={(event) => {
                props.onChoose(choice.enabled);
                item?.onActivate(event);
              }}
            >
              <SelectionContent>{choice.label}</SelectionContent>
            </button>
          );
        }}
      </For>
    </Menu>
  );
}
