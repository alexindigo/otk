// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type { ActionControl } from "@otk/client";
import ActionButton from "../ActionButton.tsx";
import ActionSlot from "../ActionSlot.tsx";
import { ChevronIcon } from "../ChromeIcons.tsx";
import ControlValue, { ControlIcon } from "../ControlValue.tsx";
import { focusControl } from "../../keyboard/focus.ts";
import Menu from "./Menu.tsx";
import { useMenuItem } from "./menu-registry.ts";
import "./MenuItem.css" with { type: "text" };

export interface MenuItemFocus {
  pending(): void;
  action(): void;
}

type IconRenderer = () => Element;
type MenuItemProps =
  & {
    label: string;
    tooltip?: string;
  }
  & (
    | { kind: "fact"; icon?: IconRenderer }
    | { kind: "submenu"; icon?: IconRenderer; children: Element }
    | (
      & { kind: "action"; action: ActionControl; title?: string }
      & (
        | { icon?: IconRenderer; statusIndicator?: never }
        | { icon?: never; statusIndicator: Element }
      )
    )
    | { kind: "detail"; icon?: IconRenderer; action: ActionControl }
    | {
      kind: "plain";
      class?: string;
      ariaLabel?: string;
      action: ActionControl;
    }
    | {
      kind: "command";
      action: ActionControl & { readonly command: string };
      hitAction?(event: MouseEvent | KeyboardEvent): ActionControl;
      optionActivation?: boolean;
      labelSuffix?: Element;
      commandName?: string;
      destructive?: boolean;
      armed?: boolean;
      pending: boolean;
      showStatus: boolean;
      focusVisible?(): boolean | undefined;
      focusPort?(focus: MenuItemFocus): void;
    }
  );

const rowClass = "otk-menu-item-row";

/** One menu row face; the adapter preserves the owning activation contract. */
export default function MenuItem(props: MenuItemProps): Element {
  const content = () => {
    if (props.kind === "action") {
      const action = props;
      return (
        <>
          <ControlIcon class="otk-menu-item-action-icon">
            {action.icon?.() ?? action.statusIndicator}
          </ControlIcon>
          <span class="otk-control-label">{action.label}</span>
        </>
      );
    }
    if (props.kind === "plain") return props.label;
    const slotted = props.kind !== "command";
    const label = (
      <span class="otk-control-label" title={slotted ? props.label : undefined}>
        {props.label}
        {props.kind === "command" ? props.labelSuffix : undefined}
      </span>
    );
    return slotted
      ? (
        <>
          <ControlIcon>{props.icon?.()}</ControlIcon>
          <ControlValue
            accessory={props.kind === "submenu" ? <ChevronIcon /> : undefined}
          >
            {label}
          </ControlValue>
        </>
      )
      : label;
  };

  if (props.kind === "fact") return <div class={rowClass}>{content()}</div>;
  if (props.kind === "submenu") {
    return (
      <Menu
        label={props.label}
        tooltip={props.tooltip}
        class="otk-menu-item-submenu"
        triggerClass={`${rowClass} otk-menu-item-submenu-trigger`}
        trigger={content()}
      >
        {props.children}
      </Menu>
    );
  }
  const item = useMenuItem({
    label: () => props.label,
    available: () => props.action.availability().available,
  });
  if (props.kind === "action") {
    return (
      <ActionButton
        class="otk-menu-item-action"
        action={props.action}
        menuItem={item}
        tooltip={props.tooltip}
        title={props.title}
      >
        {content()}
      </ActionButton>
    );
  }
  if (props.kind === "command") {
    const command = props;
    let focusStatus: (() => void) | undefined, button: HTMLElement | undefined;
    const focusAction = () =>
      focusControl(button, { focusVisible: command.focusVisible?.() });
    // Context execution reports through the command owner, not the row.
    const ownerReportsFeedback = () => {};
    command.focusPort?.({
      pending: () => focusStatus?.(),
      action: focusAction,
    });
    return (
      <ActionSlot
        class="otk-menu-item-command-row"
        pending={command.pending}
        pendingLabel="Working..."
        showStatus={command.showStatus}
        control={({ focus }) => focusStatus = focus}
        focusAction={focusAction}
      >
        <ActionButton
          action={command.action}
          menuItem={item}
          hitAction={command.hitAction}
          menu={{ kind: "command", busy: command.showStatus }}
          tooltip={command.tooltip}
          ref={(element) => button = element}
          onFeedback={ownerReportsFeedback}
          attributes={{
            "data-context-command": command.action.command,
            "data-context-option": command.optionActivation ? "" : undefined,
            "data-context-command-name": command.commandName,
          }}
          class={[
            "otk-menu-item-command",
            command.destructive ? "is-destructive" : "",
            command.armed ? "is-armed" : "",
          ].filter(Boolean).join(" ")}
        >
          {content()}
        </ActionButton>
      </ActionSlot>
    );
  }
  return (
    <ActionButton
      action={props.action}
      menuItem={item}
      menu={{ kind: "row" }}
      tooltip={props.tooltip}
      label={props.kind === "plain" ? props.ariaLabel : undefined}
      class={props.kind === "plain" ? props.class : rowClass}
    >
      {content()}
    </ActionButton>
  );
}
