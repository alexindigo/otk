// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "@solidjs/web";
import { type Element, Match, Switch } from "solid-js";
import { ControlIcon } from "./ControlValue.tsx";
import { SearchIcon } from "./ChromeIcons.tsx";
import { tooltip } from "./tooltip.ts";

type SearchFieldProps = {
  label: string;
  placeholder: string;
  value: string;
  name?: string;
  /** Keep the platform clear affordance only where the field already uses it. */
  textInput?: boolean;
  title?: string;
  tooltip?: string;
  autofocus?: boolean;
  maxLength?: number;
  frame?: "picker" | "panel";
  combobox?: { controls: string; active?: string; expanded: boolean };
  inputRef?(input: HTMLInputElement): void;
  onQuery(value: string): void;
  onKeyDown?: ComponentProps<"input">["onKeyDown"];
};

/** One native input; the controller supplies the query and owns its effects. */
export default function SearchField(props: SearchFieldProps): Element {
  const input = (
    <input
      ref={(element) => props.inputRef?.(element)}
      type={props.textInput ? undefined : "search"}
      name={props.name}
      aria-label={props.label}
      placeholder={props.placeholder}
      title={props.title}
      {...tooltip(props.tooltip)}
      autofocus={props.autofocus}
      maxlength={props.maxLength}
      value={props.value}
      role={props.combobox ? "combobox" : undefined}
      aria-controls={props.combobox?.controls}
      aria-activedescendant={props.combobox?.active}
      aria-expanded={props.combobox
        ? props.combobox.expanded ? "true" : "false"
        : undefined}
      aria-autocomplete={props.combobox ? "list" : undefined}
      onInput={(event) => props.onQuery(event.currentTarget.value)}
      onKeyDown={props.onKeyDown}
    />
  );
  return (
    <Switch fallback={input}>
      <Match when={props.frame === "panel"}>
        <label class="otk-session-search">
          <ControlIcon>
            <SearchIcon class="otk-session-search-icon" />
          </ControlIcon>
          {input}
        </label>
      </Match>
      <Match when={props.frame === "picker"}>
        <div class="otk-picker-search">
          <span class="otk-picker-search-icon">
            <SearchIcon />
          </span>
          {input}
        </div>
      </Match>
    </Switch>
  );
}
