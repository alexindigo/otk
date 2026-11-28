// SPDX-License-Identifier: LGPL-3.0-only
import "./Chips.css" with { type: "text" };
import { For, Show } from "solid-js";
import { MAX_UPLOAD_BYTES } from "@otk/protocol";
import { type Chip, inlineChip } from "./model.ts";
import FieldFeedback from "../FieldFeedback.tsx";
import PromptPill, {
  chipFeedbackID,
  type PromptPillActions,
} from "./PromptPill.tsx";

export default function Chips(props: PromptPillActions & { chips: Chip[] }) {
  const images = () => props.chips.filter((chip) => !inlineChip(chip));
  return (
    <Show when={images().length || props.chips.some((chip) => chip.validation)}>
      <div class="otk-prompt-attachments">
        <Show when={images().length}>
          <div class="otk-prompt-tray">
            <For
              each={images()}
              keyed={(chip) =>
                chip.id}
            >
              {(chip) => (
                <PromptPill
                  chip={chip()}
                  focusable
                  onOpen={props.onOpen}
                  onRemove={props.onRemove}
                />
              )}
            </For>
          </div>
        </Show>
        <For each={props.chips} keyed={(chip) => chip.id}>
          {(chip) => (
            <Show when={chip().validation === "upload-size"}>
              <FieldFeedback
                id={chipFeedbackID(chip())}
                validation={`Each upload must be ${
                  MAX_UPLOAD_BYTES / 1024 / 1024
                } MiB or smaller`}
              />
            </Show>
          )}
        </For>
      </div>
    </Show>
  );
}
