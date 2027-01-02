// SPDX-License-Identifier: LGPL-3.0-only
import { createUniqueId, onSettled, Show } from "solid-js";
import { AttachIcon } from "../../ChromeIcons.tsx";
import { tooltip } from "../../tooltip.ts";

export default function AttachControl(props: {
  disabledReason?: string;
  hint?: string;
  registerOpener(open: () => void): () => void;
  onFiles(files: File[]): void;
  onClose(): void;
}) {
  const description = `attach-${createUniqueId()}`;
  let fileInput: HTMLInputElement | undefined;
  // Pointer and native button keys must reach the file input in the same event.
  const open = (event?: MouseEvent) => {
    event?.stopPropagation();
    if (!props.disabledReason) fileInput?.click();
  };
  onSettled(() => props.registerOpener(open));

  return (
    <>
      <button
        type="button"
        class="otk-icon-button"
        aria-label="Attach files"
        aria-describedby={props.disabledReason ? description : undefined}
        aria-disabled={props.disabledReason ? "true" : undefined}
        {...tooltip(
          [props.hint, props.disabledReason].filter(Boolean).join(" ") ||
            undefined,
        )}
        onClick={open}
      >
        <AttachIcon />
      </button>
      <Show when={props.disabledReason}>
        {(reason) => (
          <span id={description} class="otk-sr-only">
            <span hidden>{props.hint}</span>
            {reason()}
          </span>
        )}
      </Show>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        aria-label="Attachments"
        onCancel={props.onClose}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          props.onFiles(files);
          props.onClose();
        }}
      />
    </>
  );
}
