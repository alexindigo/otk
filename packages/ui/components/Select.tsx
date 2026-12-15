// SPDX-License-Identifier: LGPL-3.0-only
import { type Element, Show } from "solid-js";
import ListPicker from "./ListPicker.tsx";
import PickerTrigger from "./PickerTrigger.tsx";
import "./Select.css" with { type: "text" };
import { choicePaint, unsettled } from "./Unsettled.tsx";

export interface SelectProps {
  label: string;
  tooltip?: string;
  name?: string;
  value?: string;
  triggerDetail?: string;
  triggerText?: string;
  panel?: Element;
  options: readonly {
    value: string;
    label: string;
    detail?: string;
    unavailable?: string;
  }[];
  onValue(value: string): void;
  readonly?: boolean;
  unsettled?: boolean;
  containerClass?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: "true";
}

/** Select's value participates in native forms; its UI belongs to ListPicker. */
export default function Select(props: SelectProps): Element {
  const value = () => props.value ?? props.options[0]?.value ?? "";
  const selected = () => props.options.find((item) => item.value === value());
  const label = () => props.triggerText ?? selected()?.label ?? value();
  const detail = () => props.triggerDetail ?? selected()?.detail;
  const fullLabel = () => [label(), detail()].filter(Boolean).join(": ");
  const paint = () => unsettled(choicePaint(!!props.unsettled));
  return (
    <span
      class={["otk-select", props.containerClass, paint()?.class]}
      aria-busy={paint()?.["aria-busy"]}
      style={paint()?.style}
    >
      <input type="hidden" name={props.name} value={value()} />
      <Show
        when={!props.readonly}
        fallback={
          <PickerTrigger
            kind="static"
            value={fullLabel()}
            label={props.label}
            describedBy={props["aria-describedby"]}
          />
        }
      >
        <ListPicker
          label={props.label}
          tooltip={props.tooltip ??
            `${props.label} - open the list of choices.`}
          optionTooltip={(item) => `${props.label} - set to ${item.label}.`}
          triggerLabel={`${props.label}: ${fullLabel()}`}
          trigger={
            <>
              {label()}
              <Show when={detail()}>
                {(text) => <small class="otk-select-detail">{text()}</small>}
              </Show>
            </>
          }
          triggerClass="otk-select-trigger"
          triggerAttributes={{
            "aria-describedby": props["aria-describedby"],
            "aria-invalid": props["aria-invalid"],
            name: props.name,
          }}
          selected={value()}
          replaceList={props.panel !== undefined}
          replacement={props.panel}
          groups={[{
            key: "options",
            items: props.options.map(({ detail, ...item }) => ({
              ...item,
              key: item.value,
              description: detail,
            })),
          }]}
          onPick={props.onValue}
        />
      </Show>
    </span>
  );
}
