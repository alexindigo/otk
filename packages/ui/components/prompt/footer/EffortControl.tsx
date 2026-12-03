// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import ListPicker, { type PickerItem } from "../../ListPicker.tsx";
import {
  PickerCatalogStatus,
  type PickerPhase,
} from "../PickerCatalogStatus.tsx";
import { PromptSetting } from "../labels.tsx";

export default function EffortControl(props: {
  label: string;
  hint: string;
  applied?: string;
  available: boolean;
  phase: PickerPhase;
  choices: readonly PickerItem<string | undefined>[];
  selected: string;
  openIntent?: ComponentProps<typeof ListPicker>["openIntent"];
  onClose(): void;
  onChoose(value: string | undefined): void;
  onRetry(): void;
  onFocusInput(): void;
}) {
  return (
    <Show
      when={props.available}
      fallback={
        <PromptSetting applied={!!props.applied}>{props.label}</PromptSetting>
      }
    >
      <ListPicker<string | undefined>
        label="Choose variant"
        tooltip={props.hint}
        optionTooltip={(item) =>
          `Variant ${item.label} - use this variant for the next prompt.`}
        triggerLabel={`Variant: ${props.label}`}
        class="otk-composer-picker otk-variant-picker"
        triggerClass="otk-picker-trigger"
        applied={props.applied}
        trigger={<span class="otk-picker-label">{props.label}</span>}
        groups={[{ key: "variants", items: props.choices }]}
        selected={props.selected}
        replaceList={!props.choices.length}
        replacement={
          <PickerCatalogStatus
            phase={props.phase}
            loadingCopy="Loading model variants..."
            selectable={false}
            onRetry={props.onRetry}
          />
        }
        openIntent={props.openIntent}
        onClose={props.onClose}
        onPick={props.onChoose}
        focusAfterPick={props.onFocusInput}
      />
    </Show>
  );
}
