// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, Show } from "solid-js";
import type { ModelRef } from "@otk/protocol";
import { StarIcon } from "../../ChromeIcons.tsx";
import ListPicker, {
  type PickerGroup,
  PickerStatus,
} from "../../ListPicker.tsx";
import {
  PickerCatalogStatus,
  type PickerPhase,
} from "../PickerCatalogStatus.tsx";
import { ModelLabel, PromptSetting } from "../labels.tsx";

export interface AgentModelGroup {
  key: string;
  label?: string;
  items: readonly {
    ref: ModelRef;
    key: string;
    name: string;
    providerName: string;
    subtitle?: string;
    free: boolean | null;
    favourite: boolean;
  }[];
}
export default function AgentPicker(props: {
  provider?: string;
  model?: string;
  unavailable?: boolean;
  accessibleLabel: string;
  hint: string;
  applied?: string;
  available: boolean;
  phase: PickerPhase;
  choices: readonly AgentModelGroup[];
  selected?: string;
  openIntent?: ComponentProps<typeof ListPicker>["openIntent"];
  onClose(): void;
  onChoose(model: ModelRef): void;
  onStar(model: ModelRef): void;
  onRetry(): void;
  onFocusInput(): void;
}) {
  const status = (selectable: boolean) => (
    <PickerCatalogStatus
      phase={props.phase}
      loadingCopy="Loading models..."
      selectable={selectable}
      onRetry={props.onRetry}
    />
  );
  const groups = (): readonly PickerGroup<ModelRef>[] =>
    props.choices.map((group) => ({
      ...group,
      items: group.items.map((item) => ({
        key: item.key,
        value: item.ref,
        label: item.name,
        description: item.subtitle,
        search: `${item.providerName} ${item.ref.provider} ${item.ref.model}`,
        tag: item.free ? "Free" : undefined,
        action: {
          label: `${item.favourite ? "Remove" : "Add"} ${item.name} ${
            item.favourite ? "from" : "to"
          } favourites`,
          tooltip: `Model favorite - ${
            item.favourite ? "remove" : "add"
          } ${item.name} ${item.favourite ? "from" : "to"} Favorites.`,
          content: <StarIcon filled={item.favourite} />,
          run: () => props.onStar(item.ref),
        },
      })),
    }));
  return (
    <Show
      when={props.available}
      fallback={
        <PromptSetting applied={!!props.applied}>
          <ModelLabel provider={props.provider} name={props.model} />
        </PromptSetting>
      }
    >
      <ListPicker<ModelRef>
        label="Choose model"
        tooltip={props.hint}
        optionTooltip={(item) =>
          `Model ${item.label} - use this model for the next prompt.`}
        triggerLabel={props.accessibleLabel}
        class="otk-composer-picker otk-model-picker"
        triggerClass="otk-picker-trigger otk-model-trigger"
        applied={props.applied}
        trigger={
          <ModelLabel
            class="otk-picker-label"
            emphasis
            provider={props.provider}
            name={props.model}
          />
        }
        groups={groups()}
        selected={props.selected}
        search="Search models..."
        replaceList={!props.choices.length}
        replacement={status(false)}
        status={status(true)}
        header={
          <Show when={props.unavailable}>
            <PickerStatus>
              {props.provider}/{props.model} — unavailable
            </PickerStatus>
          </Show>
        }
        openIntent={props.openIntent}
        onClose={props.onClose}
        onPick={props.onChoose}
        focusAfterPick={props.onFocusInput}
      />
    </Show>
  );
}
