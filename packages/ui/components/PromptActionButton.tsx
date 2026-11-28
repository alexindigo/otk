// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import type { PromptAction } from "../registries/prompt.ts";
import ActionButton from "./ActionButton.tsx";
import "./PromptActionButton.css" with { type: "text" };

export default function PromptActionButton(props: {
  action: PromptAction;
  form: "bar" | "menu";
  onShown?(): void;
}): Element {
  const label = () => props.action.label();
  const classes = () =>
    props.form === "bar" ? "otk-icon-button" : "otk-prompt-action-menu-row";
  return (
    <Show
      when={props.action.disclosure}
      fallback={
        <ActionButton
          action={(props.action as Extract<PromptAction, { control: unknown }>)
            .control}
          class={classes()}
          label={label()}
          title={label()}
          onShown={props.onShown}
        >
          {(props.action as Extract<PromptAction, { control: unknown }>).icon()}
          <Show when={props.form === "menu"}>
            <span class="otk-control-label">{label()}</span>
          </Show>
        </ActionButton>
      }
    >
      {(disclosure) => disclosure()(props.form, props.onShown)}
    </Show>
  );
}
