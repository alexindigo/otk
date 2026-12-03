// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, onCleanup, Show } from "solid-js";
import { focusControl } from "../../../keyboard/focus.ts";
import ActionButton from "../../ActionButton.tsx";
import PrimaryAction from "../../PrimaryAction.tsx";
import { SendIcon, StopIcon } from "../../ChromeIcons.tsx";
import "./SubmitControl.css" with { type: "text" };

export default function SubmitControl(props: {
  state: ComponentProps<typeof PrimaryAction>["state"];
  join: boolean;
  armed: boolean;
  progress?: string;
  tooltip?: string;
  description?: string;
  stop: ComponentProps<typeof PrimaryAction>["state"];
  showStop: boolean;
  stopTooltip?: string;
  onStop(): void;
  onInvoke(): void;
}) {
  let send: HTMLButtonElement | undefined;
  const stopButton = () => {
    let stop: HTMLElement | undefined;
    onCleanup(() => {
      // A disappearing Stop may return its own focus, but must not take
      // focus from the draft or another control when the turn ends.
      if (
        !props.showStop && stop && stop.ownerDocument.activeElement === stop
      ) {
        focusControl(send, { preventScroll: true });
      }
    });
    return (
      <ActionButton
        ref={(button) => stop = button}
        class="otk-primary otk-stop-button"
        data-action="stop"
        attributes={{
          "data-interrupt-confirmation": props.armed ? "true" : undefined,
        }}
        label={props.stop.label}
        busy={props.stop.pending}
        tooltip={props.stopTooltip}
        status="owner-tooltip"
        action={{
          availability: () => {
            const { available, reason } = props.stop;
            return available
              ? { available: true }
              : { available: false, reason: reason ?? "" };
          },
          subscribe: () => () => {},
          run: () => {
            if (props.stop.available) props.onStop();
            return Promise.resolve({ kind: "shown" });
          },
        }}
      >
        <StopIcon />
      </ActionButton>
    );
  };
  return (
    <div class="otk-composer-submit">
      <div class="otk-composer-stop-slot">
        <Show when={props.showStop}>{stopButton()}</Show>
      </div>
      <div class={["otk-prompt-send-slot", { "is-join": props.join }]}>
        <PrimaryAction
          ref={(button) => send = button}
          state={props.state}
          progress={props.progress}
          class={props.join
            ? "otk-primary otk-join-conversation"
            : "otk-primary otk-send-button"}
          tooltip={props.tooltip}
          description={props.description}
          onInvoke={props.onInvoke}
        >
          {props.join ? "Join the conversation" : <SendIcon />}
        </PrimaryAction>
      </div>
    </div>
  );
}
