// SPDX-License-Identifier: LGPL-3.0-only
import type { SigningPickerView } from "@otk/client";
import { type Element, Show } from "solid-js";
import Select from "./Select.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";

export default function SigningPicker(props: {
  label: string;
  caption?: Element;
  inline?: boolean;
  view: SigningPickerView;
  onPick(value: string): void;
}) {
  return (
    <>
      <div class="otk-control-row">
        {props.caption ?? <span class="otk-control-label">{props.label}</span>}
        <Select
          label={props.label}
          name="signingKey"
          containerClass="otk-execution-picker otk-control-grow"
          options={props.view.options}
          value={props.view.value}
          triggerDetail={props.inline ? props.view.inlineDetail : undefined}
          readonly={props.view.readonly}
          onValue={props.onPick}
        />
      </div>
      <Show when={!props.inline}>
        <div class="otk-control-label" title={props.view.effective}>
          {props.view.effective}
        </div>
        <div class="otk-execution-meta">{props.view.provenance}</div>
        <FeedbackStatus
          feedback={props.view.pending
            ? { kind: "pending", text: "Saving signing key..." }
            : undefined}
        />
      </Show>
    </>
  );
}
