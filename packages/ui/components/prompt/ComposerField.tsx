// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, type Element, Show } from "solid-js";
import Chips from "./Chips.tsx";
import PromptPill from "./PromptPill.tsx";
import PromptText from "./PromptText.tsx";

type Text = ComponentProps<typeof PromptText>;

export default function ComposerField(props: {
  collapsed: boolean;
  label: string;
  text: Omit<Text, "labelID" | "pill">;
  onOpen: ComponentProps<typeof Chips>["onOpen"];
  onRemove: ComponentProps<typeof Chips>["onRemove"];
  completion?: Element;
  beforeInput?: Element;
  corner?: Element;
  hasCorner: boolean;
}) {
  return (
    <>
      <label id="otk-prompt-label">{props.label}</label>
      <div class="otk-prompt-reveal" inert={props.collapsed}>
        <div class={["otk-prompt-field", { "has-corner": props.hasCorner }]}>
          <div class="otk-prompt-body">
            {props.completion}
            {props.beforeInput}
            <Chips
              chips={props.text.value.chips}
              onOpen={props.onOpen}
              onRemove={props.onRemove}
            />
            <PromptText
              {...props.text}
              labelID="otk-prompt-label"
              pill={(chip) => (
                <PromptPill
                  chip={chip()}
                  onOpen={props.onOpen}
                  onRemove={props.onRemove}
                />
              )}
            />
          </div>
          <Show when={props.hasCorner}>
            <div class="otk-prompt-corner">{props.corner}</div>
          </Show>
        </div>
      </div>
    </>
  );
}
