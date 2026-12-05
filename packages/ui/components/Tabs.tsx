// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./Tabs.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { type Element, For, Show } from "solid-js";
import { CloseIcon } from "./ChromeIcons.tsx";
import ActionButton from "./ActionButton.tsx";
import type { ActionControl } from "@otk/client";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { unsettled, type UnsettledPaint } from "./Unsettled.tsx";

interface TabPanelsProps {
  tabs: {
    id?: string;
    label: string;
    panel: () => Element;
    closeable?: boolean;
  }[];
  selected: number;
  borrowed?: boolean;
}

interface TabStripProps extends TabPanelsProps {
  tooltip?(tab: TabPanelsProps["tabs"][number]): string;
  marker?(tab: TabPanelsProps["tabs"][number]): Element;
  label: string;
  onSelect(index: number): void;
  closeAction?(id: string): ActionControl;
  unsettled?(tab: TabPanelsProps["tabs"][number]): UnsettledPaint | undefined;
  pendingTab?: { label: string; paint: UnsettledPaint };
  compact?: boolean;
  variant?: "steps";
}

function tabStripRows(props: TabStripProps) {
  const rows = props.tabs.map((tab, index) => ({
    key: tab.id ?? index,
    tab,
    pending: false,
    paint: props.unsettled?.(tab),
  }));
  if (props.pendingTab) {
    rows.push({
      key: -1,
      tab: { label: props.pendingTab.label, panel: () => undefined },
      pending: true,
      paint: props.pendingTab.paint,
    });
  }
  return rows;
}

/** Item navigation and per-item close controls; the frame owns its actions. */
export function TabStrip(props: TabStripProps): Element {
  return (
    <div
      class={["otk-tabs-header", {
        "is-compact": props.compact,
        "otk-tabs-steps": props.variant === "steps",
      }]}
    >
      <ScrollRegion
        class="otk-tabs-strip"
        frameClass="otk-tabs-strip-frame"
        axis="x"
        borrowed={!props.compact}
        role="tablist"
        aria-label={props.label}
      >
        <For
          each={tabStripRows(props)}
          keyed={(row) => row.key}
        >
          {(row, i) => {
            const tab = () => row().tab;
            const paint = () => unsettled(row().paint);
            return (
              <div class="otk-tabs-item" role="presentation">
                <button
                  type="button"
                  role="tab"
                  disabled={row().pending}
                  aria-busy={paint()?.["aria-busy"]}
                  style={paint()?.style}
                  aria-label={props.variant === "steps"
                    ? tab().label
                    : undefined}
                  data-otk-selection="horizontal"
                  {...selection({
                    kind: "selected",
                    selected: props.selected === i(),
                    class: paint()?.class ??
                      (props.variant === "steps" && i() < props.selected
                        ? "is-past"
                        : undefined),
                  })}
                  onClick={() => props.onSelect(i())}
                  {...tooltip(
                    props.tooltip?.(tab()) ?? `${tab().label} - show this tab.`,
                  )}
                >
                  <Show
                    when={props.variant === "steps"}
                    fallback={
                      <SelectionContent>
                        {row().pending ? undefined : props.marker?.(tab())}
                        <span class="otk-control-label">{tab().label}</span>
                      </SelectionContent>
                    }
                  >
                    <SelectionContent class="otk-step-content">
                      <span class="otk-step-dot" aria-hidden="true" />
                      <span class="otk-step-label otk-control-label">
                        {tab().label}
                      </span>
                    </SelectionContent>
                  </Show>
                </button>
                <Show
                  when={props.closeAction && tab().closeable !== false &&
                    tab().id}
                >
                  {(id) => (
                    <ActionButton
                      action={props.closeAction!(id())}
                      class="otk-icon-button"
                      label={`Close ${tab().label}`}
                      title={`Close ${tab().label}`}
                    >
                      <CloseIcon />
                    </ActionButton>
                  )}
                </Show>
              </div>
            );
          }}
        </For>
      </ScrollRegion>
    </div>
  );
}

/** Panels share one grid cell, so natural height follows the tallest tab. */
export function TabPanels(props: TabPanelsProps): Element {
  return (
    <ScrollRegion
      borrowed={props.borrowed}
      class={[
        "otk-tabs-panels",
        { "otk-tabs-borrowed": props.borrowed },
      ]}
    >
      <For
        each={props.tabs}
        keyed={(tab) => tab.id ?? props.tabs.indexOf(tab)}
      >
        {(tab, i) => (
          <div
            class="otk-tabs-panel"
            role="tabpanel"
            data-active={props.selected === i() ? "true" : "false"}
            hidden={props.borrowed && props.selected !== i()}
            inert={props.selected !== i()}
          >
            {tab().panel()}
          </div>
        )}
      </For>
    </ScrollRegion>
  );
}

/** Standalone item collection with no container chrome. */
export default function Tabs(props: TabStripProps): Element {
  return (
    <div class="otk-tabs">
      <TabStrip
        label={props.label}
        tooltip={props.tooltip}
        marker={props.marker}
        tabs={props.tabs}
        selected={props.selected}
        onSelect={props.onSelect}
        closeAction={props.closeAction}
        compact={props.compact}
        variant={props.variant}
      />
      <TabPanels tabs={props.tabs} selected={props.selected} />
    </div>
  );
}
