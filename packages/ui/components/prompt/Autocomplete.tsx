// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import "./Autocomplete.css" with { type: "text" };
import ScrollRegion from "../ScrollRegion.tsx";
import { selection } from "../selection.ts";
import SelectionContent from "../SelectionContent.tsx";
import { For } from "solid-js";
import type { Feedback } from "@otk/client";
import FeedbackStatus from "../FeedbackStatus.tsx";
import type { CompletionOption } from "./autocomplete.ts";
export default function Autocomplete(
  props: {
    options: CompletionOption[];
    selected: number;
    feedback: readonly Feedback[];
    onSelect(index: number): void;
  },
) {
  return (
    <div class="otk-autocomplete">
      <For
        each={props.feedback}
        keyed={(status) => status.action?.description ?? status.text}
      >
        {(status) => (
          <FeedbackStatus
            class="otk-autocomplete-feedback"
            feedback={status()}
            compact
          />
        )}
      </For>
      <ScrollRegion
        class="otk-autocomplete-list"
        role="listbox"
        aria-label="Prompt completions"
        reveal={{
          selector: '[role="option"][aria-selected="true"]',
          get key() {
            return JSON.stringify([
              props.selected,
              props.options[props.selected]?.id,
            ]);
          },
        }}
      >
        <For each={props.options} keyed={(option) => option.id}>
          {(option, index) => (
            <button
              {...tooltip(
                "Suggestion - insert this command or reference in the draft.",
              )}
              type="button"
              role="option"
              data-otk-selection="vertical"
              {...selection({
                kind: "selected",
                selected: props.selected === index(),
              })}
              onClick={() => props.onSelect(index())}
            >
              <SelectionContent class="otk-autocomplete-content">
                <span>{option().label}{option().directory ? "/" : ""}</span>
                <span class="otk-muted">{option().description}</span>
              </SelectionContent>
            </button>
          )}
        </For>
      </ScrollRegion>
    </div>
  );
}
