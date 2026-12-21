// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, createMemo } from "solid-js";
import PrimaryAction from "../../PrimaryAction.tsx";
import { SendIcon, StopIcon } from "../../ChromeIcons.tsx";
import { submitFace } from "../composer-rules.ts";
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
  const face = createMemo(() => submitFace(props.join, props.stop));
  function icon() {
    switch (face().kind) {
      case "join":
        return "Join the conversation";
      case "stop":
        return <StopIcon />;
      case "send":
        return <SendIcon />;
    }
  }
  return (
    <div class="otk-composer-submit">
      <div class={["otk-prompt-send-slot", { "is-join": props.join }]}>
        <PrimaryAction
          state={props.state}
          action={face().action}
          armed={props.armed}
          class={face().class}
          tooltip={props.tooltip}
          description={props.description}
          onInvoke={props.onInvoke}
        >
          {icon()}
        </PrimaryAction>
      </div>
    </div>
  );
}
