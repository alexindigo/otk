// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import "./Editor.css" with { type: "text" };
import ScrollRegion from "../ScrollRegion.tsx";
import { ownedAction } from "../../keyboard/context.tsx";
import { type ComponentProps, createEffect, Show } from "solid-js";
import PromptText from "./PromptText.tsx";
import PromptPill, { type PromptPillActions } from "./PromptPill.tsx";
import Chips from "./Chips.tsx";
export default function Editor(
  props: {
    value: string;
    title: string;
    readonly?: boolean;
    plain?: boolean;
    prompt?:
      & Omit<ComponentProps<typeof PromptText>, "labelID" | "pill">
      & PromptPillActions
      & { onDrop(event: DragEvent): void };
    onChange(value: string): void;
    onSave(): void;
    onCancel(): void;
    initialFocus?(control: HTMLElement): void;
  },
) {
  const cancel = ownedAction("editor.cancel", () => props.onCancel());
  const save = ownedAction("editor.save", () => props.onSave());
  return (
    <div class="otk-editor">
      <p>Save to keep changes</p>
      <Show
        when={!props.plain && props.prompt}
        fallback={
          <ScrollRegion
            as="textarea"
            autofocus
            ref={(control) => props.initialFocus?.(control)}
            name="editor"
            aria-label="Editor text"
            value={props.value}
            readonly={props.readonly}
            onInput={(event) => props.onChange(event.currentTarget.value)}
          />
        }
      >
        {(prompt) => (
          <div
            class="otk-editor-prompt"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => prompt().onDrop(event)}
          >
            <label id="otk-editor-label" hidden>
              Editor text
            </label>
            <Chips
              chips={prompt().value.chips}
              onOpen={prompt().onOpen}
              onRemove={prompt().onRemove}
            />
            <PromptText
              {...prompt()}
              id="otk-editor-input"
              autofocus
              layout="fill"
              labelID="otk-editor-label"
              control={(control) => {
                prompt().control(control);
                // The shared surface may remount after composition/repaint.
                // Its root is reactive; focus registration stays with the dialog.
                createEffect(control.root, (root) => {
                  if (root) props.initialFocus?.(root);
                });
              }}
              pill={(chip) => (
                <PromptPill
                  chip={chip()}
                  onOpen={prompt().onOpen}
                  onRemove={prompt().onRemove}
                />
              )}
            />
          </div>
        )}
      </Show>
      <footer>
        <button
          {...tooltip(
            "Prompt editor - close without applying the editor changes.",
          )}
          type="button"
          disabled={props.readonly}
          onClick={() => void cancel()}
        >
          Cancel
        </button>
        <button
          {...tooltip(
            "Prompt editor - apply this text to the draft and close the editor.",
          )}
          type="button"
          disabled={props.readonly}
          onClick={() => void save()}
        >
          Save
        </button>
      </footer>
    </div>
  );
}
