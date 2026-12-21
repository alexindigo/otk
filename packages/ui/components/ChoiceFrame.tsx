// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { type Element, Show } from "solid-js";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { CheckboxMarkIcon, RadioMarkIcon } from "./ChromeIcons.tsx";
import "./ChoiceFrame.css" with { type: "text" };

/** Owns the same label/detail, selection and accessory frame for every choice. */
export function ChoiceFrame(props: {
  label: string;
  description?: string;
  editor?(): Element;
  accessory?(): Element;
  selected: boolean;
  multiple?: boolean;
  onPick(event: MouseEvent): void;
  row?(element: HTMLElement): void;
}) {
  const state = () => ({
    class: "otk-choice-frame",
    kind: "pressed" as const,
    selected: props.selected,
  });
  const marker = () =>
    props.multiple
      ? <CheckboxMarkIcon checked={props.selected} class="otk-choice-mark" />
      : <RadioMarkIcon checked={props.selected} class="otk-choice-mark" />;
  const help = () =>
    props.editor
      ? "Custom answer - select this choice and put the cursor in its text field."
      : `Answer ${props.label} - select it, or add or remove it when more than one answer is allowed.`;
  const content = () => (
    <>
      <span class="otk-choice-mark-slot" aria-hidden="true">{marker()}</span>
      <span class="otk-choice-body">
        <Show when={!props.editor} fallback={props.editor?.()}>
          <span class="otk-choice-label">{props.label}</span>
          <Show when={props.description}>
            <span class="otk-choice-detail">
              {" "}
              {props.description}
            </span>
          </Show>
        </Show>
      </span>
    </>
  );
  return (
    <div class="otk-choice-row">
      <Show
        when={props.editor}
        fallback={
          <button
            type="button"
            data-question-row
            data-otk-selection="vertical"
            data-otk-selection-mark="external"
            ref={(element) => props.row?.(element)}
            {...selection(state())}
            {...tooltip(help())}
            onClick={props.onPick}
          >
            <SelectionContent class="otk-choice-content">
              {content()}
            </SelectionContent>
          </button>
        }
      >
        <div
          data-question-row
          data-otk-selection="vertical"
          data-otk-selection-mark="external"
          role="button"
          aria-label={props.label}
          {...tooltip(help())}
          tabindex="-1"
          ref={(element) => props.row?.(element)}
          {...selection(state())}
          onClick={props.onPick}
        >
          <SelectionContent class="otk-choice-content">
            {content()}
          </SelectionContent>
        </div>
      </Show>
      <Show when={props.accessory}>
        <span class="otk-choice-accessory">{props.accessory?.()}</span>
      </Show>
    </div>
  );
}
