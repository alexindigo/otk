// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import "./Editor.css" with { type: "text" };
import ScrollRegion from "../ScrollRegion.tsx";
import { ownedAction } from "../../keyboard/context.tsx";
export default function Editor(
  props: {
    value: string;
    title: string;
    readonly?: boolean;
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
