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
    slot?: string;
    defaultOffer?: true;
  }[];
}
export interface AgentModelPick {
  ref: ModelRef;
  slot?: string;
  defaultOffer?: true;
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
  onChoose(model: ModelRef, slot?: string, defaultOffer?: true): void;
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
  const groups = (): readonly PickerGroup<AgentModelPick>[] =>
    props.choices.map((group) => ({
      ...group,
      items: group.items.map((item) => ({
        key: item.key,
        value: {
          ref: item.ref,
          ...(item.slot ? { slot: item.slot } : {}),
          ...(item.defaultOffer ? { defaultOffer: item.defaultOffer } : {}),
        },
        label: item.name,
        description: item.subtitle,
        search: `${item.providerName} ${item.ref.provider} ${item.ref.model} ${
          item.subtitle ?? ""
        }`,
        tag: item.free ? "Free" : undefined,
        ...(item.defaultOffer ? {} : {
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
        }),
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
      <ListPicker<AgentModelPick>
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
        onPick={(pick) =>
          props.onChoose(pick.ref, pick.slot, pick.defaultOffer)}
        focusAfterPick={props.onFocusInput}
      />
    </Show>
  );
}
