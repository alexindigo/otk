// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import AttachControl from "./AttachControl.tsx";
import TerminalControl from "./TerminalControl.tsx";
import SubmitControl from "./SubmitControl.tsx";
import "./ControlsGroup.css" with { type: "text" };

export default function ControlsGroup(props: {
  attach?: ComponentProps<typeof AttachControl>;
  terminal?: ComponentProps<typeof TerminalControl>;
  submit: ComponentProps<typeof SubmitControl>;
}) {
  return (
    <div class="otk-composer-controls">
      <div class="otk-composer-attach-slot">
        <Show when={props.attach}>
          {(attach) => <AttachControl {...attach()} />}
        </Show>
      </div>
      <div class="otk-composer-terminal-slot">
        <Show when={props.terminal}>
          {(terminal) => <TerminalControl {...terminal()} />}
        </Show>
      </div>
      <div class="otk-composer-submit-slot">
        <SubmitControl {...props.submit} />
      </div>
    </div>
  );
}
