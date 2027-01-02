// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { type Element, For, Show } from "solid-js";
import { fittedActionControl } from "./fitted-action-control.ts";
import OverflowRow from "./OverflowRow.tsx";
import { MoreIcon } from "./ChromeIcons.tsx";
import Menu from "./surface/Menu.tsx";
import MenuItem from "./surface/MenuItem.tsx";
import "./FittedActions.css" with { type: "text" };

export interface FittedAction {
  key: string;
  label: string;
  ariaLabel?: string;
  class?: string;
  icon?(): Element;
  disabled?: boolean;
  title?: string;
  run(): void;
}

const pillClass = (icon?: () => Element) =>
  icon ? "otk-icon-button" : "otk-pill otk-fitted-action-pill";

/** Action labels fit in full or move to the shared More surface. */
export default function FittedActions(
  props: { items: readonly FittedAction[]; inline?: boolean },
): Element {
  return (
    <div class={["otk-fitted-actions", { "is-inline": props.inline === true }]}>
      <OverflowRow
        items={props.items}
        required={[]}
        intrinsic={props.inline}
        singleLine={props.inline}
        measure={(item) => (
          <span class={pillClass(item().icon)}>
            <Show when={item().icon} fallback={item().label}>
              {(icon) => icon()()}
            </Show>
          </span>
        )}
        more={(keys) => (
          <Menu
            label="More actions"
            tooltip="More actions - open the actions that do not fit in this row."
            trigger={<MoreIcon />}
            triggerClass="otk-icon-button"
          >
            <For
              each={props.items.filter((item) => keys().includes(item.key))}
              keyed={(item) =>
                item.key}
            >
              {(item) => (
                <MenuItem
                  kind="plain"
                  label={item().label}
                  tooltip={item().title}
                  ariaLabel={item().ariaLabel}
                  class={item().class}
                  action={fittedActionControl(item)}
                />
              )}
            </For>
          </Menu>
        )}
      >
        {(item) => (
          <button
            type="button"
            class={[pillClass(item().icon), item().class]
              .filter(Boolean).join(" ")}
            aria-label={item().ariaLabel ?? item().label}
            disabled={item().disabled}
            {...tooltip(item().title)}
            onClick={() => item().run()}
          >
            <Show when={item().icon} fallback={item().label}>
              {(icon) => icon()()}
            </Show>
          </button>
        )}
      </OverflowRow>
    </div>
  );
}
