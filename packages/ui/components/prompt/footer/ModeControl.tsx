// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import ListPicker, { type PickerItem } from "../../ListPicker.tsx";
import {
  PickerCatalogStatus,
  type PickerPhase,
} from "../PickerCatalogStatus.tsx";
import { PromptSetting } from "../labels.tsx";

export default function ModeControl(props: {
  label: string;
  accessibleLabel: string;
  hint: string;
  applied?: string;
  color?: string;
  available: boolean;
  phase: PickerPhase;
  choices: readonly PickerItem[];
  selected?: string;
  openIntent?: ComponentProps<typeof ListPicker>["openIntent"];
  onClose(): void;
  onChoose(value: string): void;
  onRetry(): void;
  onFocusInput(): void;
}) {
  const status = (selectable: boolean) => (
    <PickerCatalogStatus
      phase={props.phase}
      loadingCopy="Loading agents..."
      selectable={selectable}
      onRetry={props.onRetry}
    />
  );
  return (
    <Show
      when={props.available}
      fallback={
        <PromptSetting applied={!!props.applied}>{props.label}</PromptSetting>
      }
    >
      <ListPicker
        label="Choose agent"
        tooltip={props.hint}
        optionTooltip={(item) =>
          `Agent ${item.label} - use this agent for the next prompt.`}
        triggerLabel={props.accessibleLabel}
        class="otk-composer-picker otk-agent-picker"
        triggerClass="otk-picker-trigger"
        applied={props.applied}
        triggerColor={props.color}
        trigger={
          <span class="otk-composer-agent otk-picker-label">{props.label}</span>
        }
        groups={[{ key: "agents", items: props.choices }]}
        selected={props.selected}
        replaceList={!props.choices.length}
        replacement={status(false)}
        status={status(true)}
        openIntent={props.openIntent}
        onClose={props.onClose}
        onPick={props.onChoose}
        focusAfterPick={props.onFocusInput}
      />
    </Show>
  );
}
