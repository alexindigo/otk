// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import PrimaryAction from "../../PrimaryAction.tsx";
import ActionButton from "../../ActionButton.tsx";
import { SendIcon, StopIcon } from "../../ChromeIcons.tsx";
import "./SubmitControl.css" with { type: "text" };

export default function SubmitControl(props: {
  state: ComponentProps<typeof PrimaryAction>["state"];
  join: boolean;
  armed: boolean;
  progress?: string;
  tooltip?: string;
  description?: string;
  stop: boolean;
  steer?: {
    action: ComponentProps<typeof ActionButton>["action"];
    label: string;
    tooltip?: string;
  };
  onInvoke(): void;
}) {
  return (
    <div class="otk-composer-submit">
      <div class="otk-prompt-steer-slot">
        <Show when={props.steer}>
          {(steer) => (
            <ActionButton
              action={steer().action}
              class="otk-button"
              tooltip={steer().tooltip}
            >
              {steer().label}
            </ActionButton>
          )}
        </Show>
      </div>
      <div class={["otk-prompt-send-slot", { "is-join": props.join }]}>
        <PrimaryAction
          state={props.state}
          armed={props.armed}
          progress={props.progress}
          class={props.join
            ? "otk-primary otk-join-conversation"
            : "otk-primary otk-send-button"}
          tooltip={props.tooltip}
          description={props.description}
          onInvoke={props.onInvoke}
        >
          {props.join
            ? "Join the conversation"
            : props.stop
            ? <StopIcon />
            : <SendIcon />}
        </PrimaryAction>
      </div>
    </div>
  );
}
