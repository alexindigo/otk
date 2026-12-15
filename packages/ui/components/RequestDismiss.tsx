// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { Show } from "solid-js";
import ActionButton from "./ActionButton.tsx";
import { requestControl } from "./collapsed-request.ts";

export function NativeQuestionDismiss(props: {
  disabled?: boolean;
  hidden?: boolean;
  onDismiss(): void;
}) {
  return (
    <Show when={!props.hidden}>
      <ActionButton
        class="otk-pill"
        tooltip="Dismiss - ends the agent's run"
        status="owner-tooltip"
        action={requestControl(() => props.onDismiss(), () =>
          props.disabled ? "Question response unavailable" : undefined)}
      >
        Dismiss
      </ActionButton>
    </Show>
  );
}
/** Presentation-only intent. It never answers or cancels native work. */
export default function RequestDismiss(props: { onDismiss?: () => void }) {
  return (
    <Show when={props.onDismiss}>
      <button
        {...tooltip(
          "Request on this device - hide the prompt without answering the agent.",
        )}
        type="button"
        class="otk-pill"
        data-request-dismiss
        onClick={() => props.onDismiss?.()}
      >
        Hide
      </button>
    </Show>
  );
}
