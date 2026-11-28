// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import "./Chips.css" with { type: "text" };
import { createUniqueId, For, Show } from "solid-js";
import type { Chip } from "./model.ts";
import { ownedAction } from "../../keyboard/context.tsx";
import FieldFeedback from "../FieldFeedback.tsx";
import { CloseIcon } from "../ChromeIcons.tsx";
import { MAX_UPLOAD_BYTES } from "@otk/protocol";
function title(chip: Chip): string | undefined {
  const part = chip.part;
  return part.kind === "file" && part.source !== "path" ? part.name : undefined;
}
function thumbnail(chip: Chip): string | undefined {
  const part = chip.part;
  return part.kind === "file" && part.source === "upload" &&
      part.mime.startsWith("image/") && part.dataBase64
    ? `data:${part.mime};base64,${part.dataBase64}`
    : undefined;
}
export default function Chips(
  props: {
    chips: Chip[];
    onOpen(chip: Chip): void;
    onRemove(chip: Chip): void;
  },
) {
  const feedbackPrefix = createUniqueId();
  const feedbackID = (chip: Chip) => `${feedbackPrefix}-${chip.id}`;
  const open = ownedAction("chip.open", (chip: Chip) => props.onOpen(chip), {
    arguments: { type: "object", properties: { id: { type: "string" } } },
  });
  const remove = ownedAction(
    "chip.remove",
    (chip: Chip) => props.onRemove(chip),
    { arguments: { type: "object", properties: { id: { type: "string" } } } },
  );
  return (
    <div class="otk-prompt-attachments">
      <div class="otk-prompt-chips">
        <For each={props.chips} keyed={(chip) => chip.id}>
          {(chip) => (
            <div
              class={["otk-prompt-chip", { "has-error": !!chip().validation }]}
              aria-busy={chip().pending ? "true" : "false"}
            >
              <button
                {...tooltip(
                  `Attachment ${chip().label} - open the attached file preview.${
                    title(chip()) && title(chip()) !== chip().label
                      ? ` ${title(chip())}`
                      : ""
                  }`,
                )}
                type="button"
                class="otk-control-grow"
                aria-describedby={chip().validation
                  ? feedbackID(chip())
                  : undefined}
                onClick={() => void open(chip())}
              >
                <Show when={thumbnail(chip())}>
                  <img
                    class="otk-prompt-thumbnail"
                    src={thumbnail(chip())}
                    alt=""
                  />
                </Show>
                <span class="otk-control-label">
                  {chip().label}
                  {chip().pending ? " reading..." : ""}
                </span>
              </button>
              <button
                {...tooltip(
                  `Attachment ${chip().label} - remove this file from the draft.`,
                )}
                type="button"
                aria-label={`Remove ${chip().label}`}
                onClick={() => void remove(chip())}
              >
                <CloseIcon />
              </button>
            </div>
          )}
        </For>
      </div>
      <For each={props.chips} keyed={(chip) => chip.id}>
        {(chip) => (
          <Show when={chip().validation === "upload-size"}>
            <FieldFeedback
              id={feedbackID(chip())}
              validation={`Each upload must be ${
                MAX_UPLOAD_BYTES / 1024 / 1024
              } MiB or smaller`}
            />
          </Show>
        )}
      </For>
    </div>
  );
}
