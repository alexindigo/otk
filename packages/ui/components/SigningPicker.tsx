// SPDX-License-Identifier: LGPL-3.0-only
import type { SigningPickerIntent, SigningPickerView } from "@otk/client";
import { type Element, For, Show } from "solid-js";
import Select from "./Select.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import Checkbox from "./Checkbox.tsx";

export default function SigningPicker(props: {
  label: string;
  caption?: Element;
  inline?: boolean;
  view: SigningPickerView;
  onPick(value: SigningPickerIntent): void;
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
          triggerText={props.view.allowed.length > 1
            ? props.view.effective
            : undefined}
          triggerDetail={props.inline
            ? props.view.allowed.length > 1 && !props.view.pending
              ? props.view.provenance
              : props.view.inlineDetail
            : undefined}
          readonly={props.view.readonly}
          onValue={props.onPick}
          panel={
            <div class="otk-picker-content">
              <fieldset disabled={props.view.readonly || props.view.pending}>
                <legend>Allowed keys</legend>
                <For
                  each={props.view.options.filter((option) =>
                    option.value !== "inherit"
                  )}
                >
                  {(option) => (
                    <label
                      class="otk-control-row"
                      title={option.detail ?? option.unavailable}
                    >
                      <Checkbox
                        checked={props.view.allowed.includes(option.value)}
                        onChange={(event) =>
                          props.onPick({
                            key: option.value,
                            checked: event.currentTarget.checked,
                          })}
                      />
                      <span class="otk-control-label">{option.label}</span>
                    </label>
                  )}
                </For>
              </fieldset>
              <div class="otk-control-row">
                <span class="otk-control-label">Use by default</span>
                <Select
                  label="Use by default"
                  name="signingDefaultKey"
                  options={props.view.defaultOptions}
                  value={props.view.value}
                  readonly={props.view.readonly || props.view.pending ||
                    !props.view.allowed.length}
                  onValue={props.onPick}
                />
              </div>
            </div>
          }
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
