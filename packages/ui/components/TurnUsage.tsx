// SPDX-License-Identifier: LGPL-3.0-only
import "./TurnUsage.css" with { type: "text" };
import { onCleanup, Show } from "solid-js";
import {
  type MessagePresentation,
  type TurnUsage as Usage,
  turnUsageLabel,
} from "@otk/client";
import Popover, { type PopoverControl } from "./surface/Popover.tsx";
import UsageDetail from "./UsageDetail.tsx";
import { MetaText } from "./ChromeMeta.tsx";
/** Cheap index summary; only opening acquires the injected detail lifetime. */
export default function TurnUsage(props: {
  usage: NonNullable<MessagePresentation["usage"]>;
  showCost: boolean;
  detail(): Usage | undefined;
  error?(): import("@otk/client").FailureValue | undefined;
  open?(): () => void;
  control?(control: { open(): void }): void;
}): import("solid-js").Element {
  let release: (() => void) | undefined;
  const close = () => {
    release?.();
    release = undefined;
  };
  onCleanup(close);
  const labels = () => turnUsageLabel(props.usage, props.showCost);
  const summaryLabel = () => (
    <>
      <span class="otk-turn-usage-full">
        <MetaText items={labels().parts} />
      </span>
      <span
        class="otk-turn-usage-compact"
        data-label="Usage"
        aria-hidden="true"
      />
    </>
  );
  return (
    <Show
      when={!!props.open}
      fallback={
        <span
          class="otk-control-label"
          role="group"
          aria-label={labels().label}
        >
          {summaryLabel()}
        </span>
      }
    >
      {(_available) => {
        let popover!: PopoverControl;
        const expanded = () => popover?.expanded() ?? false;
        return (
          <Popover
            tooltip="Turn usage - pin this reply's token, time and cost breakdown open."
            class="otk-turn-usage"
            triggerClass="otk-turn-usage-trigger"
            label="Turn usage"
            triggerLabel={labels().label}
            title="Turn usage"
            size="wide"
            preview
            control={(value) => {
              popover = value;
              props.control?.({ open: () => popover.open() });
            }}
            trigger={summaryLabel()}
            onOpen={() => {
              release ??= props.open?.();
            }}
            onClose={close}
          >
            <UsageDetail
              usage={expanded() && !props.error?.()
                ? props.detail()
                : undefined}
              error={expanded() ? props.error?.() : undefined}
              showCost={props.showCost}
            />
          </Popover>
        );
      }}
    </Show>
  );
}
