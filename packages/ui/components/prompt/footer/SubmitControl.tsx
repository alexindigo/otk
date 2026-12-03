// SPDX-License-Identifier: LGPL-3.0-only
import type { ComponentProps } from "solid-js";
import PrimaryAction from "../../PrimaryAction.tsx";
import { SendIcon, StopIcon } from "../../ChromeIcons.tsx";
import "./SubmitControl.css" with { type: "text" };

export default function SubmitControl(props: {
  state: ComponentProps<typeof PrimaryAction>["state"];
  join: boolean;
  stop: boolean;
  armed: boolean;
  tooltip?: string;
  description?: string;
  onInvoke(): void;
}) {
  return (
    <div class="otk-composer-submit">
      <div class={["otk-prompt-send-slot", { "is-join": props.join }]}>
        <PrimaryAction
          state={props.state}
          action={props.stop ? "stop" : undefined}
          armed={props.armed}
          class={props.join
            ? "otk-primary otk-join-conversation"
            : props.stop
            ? "otk-primary otk-stop-button"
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
