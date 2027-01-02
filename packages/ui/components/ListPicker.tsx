// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import type { ComponentProps } from "@solidjs/web";
import "./ListPicker.css" with { type: "text" };
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  Show,
} from "solid-js";
import { isCancellation } from "@otk/protocol";
import VirtualList, { type VirtualListControl } from "./VirtualList.tsx";
import { pickerProjection } from "./picker-projection.ts";
import Popover, {
  type PopoverControl,
  PopoverFace,
} from "./surface/Popover.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import PickerTrigger from "./PickerTrigger.tsx";
import SearchField from "./SearchField.tsx";
import type { UnsettledPaint } from "./Unsettled.tsx";

const pickerClass = (extra?: string) => `otk-list-picker ${extra ?? ""}`;
const triggerClass = (extra?: string) => `otk-control-trigger ${extra ?? ""}`;

/** The trigger's intrinsic geometry without its interactive lifetime. */
export function ListPickerFace(props: {
  class?: string;
  triggerClass?: string;
  children: Element;
}): Element {
  return (
    <PopoverFace
      class={pickerClass(props.class)}
      triggerClass={triggerClass(props.triggerClass)}
    >
      <PickerTrigger kind="list">{props.children}</PickerTrigger>
    </PopoverFace>
  );
}

export function PickerHeading(props: { children: Element }) {
  return <h3 class="otk-picker-heading otk-control-label">{props.children}</h3>;
}
export function PickerStatus(
  props: { children: Element; role?: "status" | "alert" },
) {
  return <div class="otk-picker-status" role={props.role}>{props.children}
  </div>;
}

export interface PickerItem<T = string> {
  key: string;
  value: T;
  label: string;
  description?: string;
  tooltip?: string;
  search?: string;
  color?: string;
  tag?: string;
  qualifier?: Element;
  leading?: Element;
  unavailable?: string;
  action?: { label: string; tooltip?: string; content: Element; run(): void };
}
export interface PickerGroup<T = string> {
  key: string;
  label?: string;
  items: readonly PickerItem<T>[];
}
export interface ListPickerControl {
  open: PopoverControl["open"];
  close: PopoverControl["close"];
}
const NO_GROUPS: readonly PickerGroup<never>[] = [];

/** Shared list interaction; data, persistence and pick consequences are injected. */
export default function ListPicker<T = string>(props: {
  label: string;
  triggerLabel?: string;
  tooltip?: string;
  optionTooltip?(item: PickerItem<T>): string;
  applied?: string;
  triggerColor?: string;
  trigger?: Element;
  triggerClass?: string;
  triggerAttributes?: Pick<
    ComponentProps<"button">,
    "name" | "aria-describedby" | "aria-invalid"
  >;
  triggerUnsettled?: UnsettledPaint;
  groups: readonly PickerGroup<T>[];
  selected?: string;
  search?: string;
  status?: Element;
  loading?: boolean;
  error?: import("./FeedbackStatus.tsx").FeedbackInput;
  header?: Element;
  class?: string;
  candidateMark?: boolean;
  compact?: boolean;
  footer?: Element;
  replaceList?: boolean;
  replacement?: Element;
  onClose?(): void;
  onPick(value: T): void;
  openIntent?: ComponentProps<typeof Popover>["openIntent"];
  onOpen?(): void;
  focusAfterPick?(): void;
  control?(control: ListPickerControl): void;
}): Element {
  const id = createUniqueId();
  const [query, setQuery] = createSignal("");
  const [highlighted, setHighlighted] = createSignal<string>();
  const [focused, setFocused] = createSignal<{
    key: string;
    control: HTMLElement;
  }>();
  const [popover, bindPopover] = createSignal<PopoverControl>();
  let window: VirtualListControl | undefined,
    list: HTMLElement | undefined,
    search: HTMLInputElement | undefined;
  const opened = () => popover()?.expanded() ?? false;
  // Catalog projection has no query/candidate dependency. A query scans once;
  // each row then borrows indexed facts rather than rebuilding the population.
  const groups = createMemo(() => opened() ? props.groups : NO_GROUPS);
  const snapshot = createMemo(() => pickerProjection(groups(), query()));
  const candidate = createMemo(() => {
    const { indices, available } = snapshot();
    const highlightedKey = highlighted(), selectedKey = props.selected;
    return highlightedKey !== undefined && indices.has(highlightedKey)
      ? highlightedKey
      : !props.candidateMark && selectedKey !== undefined &&
          indices.has(selectedKey)
      ? selectedKey
      : available[0];
  });
  const pins = createMemo(() =>
    [...new Set([candidate(), props.selected])].flatMap((key) =>
      key !== undefined && snapshot().items.has(key) ? [`option:${key}`] : []
    )
  );
  const optionID = (key: string) => `${id}-${encodeURIComponent(key)}`;
  const activeDescendant = () => {
    const key = candidate();
    return key === undefined ? undefined : optionID(key);
  };
  const focusTarget = () => props.search ? search : list;
  createEffect(
    () => opened() ? { key: candidate(), snapshot: snapshot() } : undefined,
    (current) => {
      if (current?.key !== undefined) {
        void window?.reveal(`option:${current.key}`).catch((error) => {
          if (
            !isCancellation(error) && opened() &&
            snapshot() === current.snapshot && candidate() === current.key
          ) throw error;
        });
      }
    },
  );
  let waitingFocus: Node | null | undefined;
  // A new group projection can still leave the picker in the same phase.
  // Only a phase transition may hand focus to the input or listbox.
  const phase = createMemo(() =>
    !opened() ? "closed" : props.replaceList ? "status" : "list"
  );
  createEffect(
    phase,
    (phase) => {
      if (phase === "status") {
        waitingFocus = document.activeElement;
        return;
      }
      // A status can open before the interactive content exists. Hand off
      // focus when the list mounts, but do not pull it back from another control.
      const active = document.activeElement;
      if (
        phase === "list" &&
        (waitingFocus === undefined || active === waitingFocus ||
          active === document.body)
      ) focusTarget()?.focus();
      waitingFocus = undefined;
    },
  );
  createEffect(
    () => opened() ? { snapshot: snapshot(), focused: focused() } : undefined,
    (current) => {
      const target = current?.focused;
      if (!current || !target || current.snapshot.items.has(target.key)) return;
      const active = document.activeElement;
      if (
        active === target.control ||
        (!target.control.isConnected && active === document.body)
      ) focusTarget()?.focus({ preventScroll: true });
      setFocused(undefined);
    },
  );
  const focusOption = (key: string, control: HTMLElement) => {
    setFocused({ key, control });
    setHighlighted(key);
  };
  const pick = (key: string) => {
    const item = snapshot().items.get(key);
    if (!item || item.unavailable) return;
    props.onPick(item.value);
    popover()?.close(props.focusAfterPick);
  };
  const move = (key: string) => {
    const { available: items, indices } = snapshot();
    if (!items.length) return;
    const at = indices.get(candidate()!) ?? 0;
    const next = key === "Home"
      ? 0
      : key === "End"
      ? items.length - 1
      : (at + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    setHighlighted(items[next]);
  };
  const searchFor = (value: string) => {
    setQuery(value);
    setHighlighted(undefined);
  };
  return (
    <Popover
      label={props.label}
      triggerLabel={props.triggerLabel}
      tooltip={props.tooltip ?? `${props.label} - open the list of choices.`}
      busy={props.loading}
      applied={props.applied}
      triggerColor={props.triggerColor}
      trigger={props.trigger === undefined
        ? undefined
        : <PickerTrigger kind="list">{props.trigger}</PickerTrigger>}
      triggerClass={triggerClass(props.triggerClass)}
      triggerAttributes={props.triggerAttributes}
      triggerUnsettled={props.triggerUnsettled}
      class={pickerClass(props.class)}
      size={props.compact ? "picker" : undefined}
      scroll={props.replaceList ? "surface" : "content"}
      control={(control) => {
        bindPopover(control);
        props.control?.({ open: control.open, close: control.close });
      }}
      onOpen={() => {
        setQuery("");
        setHighlighted(undefined);
        props.onOpen?.();
      }}
      onClose={() => {
        setFocused(undefined);
        window = undefined;
        list = undefined;
        search = undefined;
        props.onClose?.();
      }}
      openIntent={props.openIntent}
    >
      <Show when={opened()}>
        <Show
          when={props.replaceList}
          fallback={
            <div
              class={["otk-picker-content has-list", {
                "is-compact": props.compact,
              }]}
              aria-busy={props.loading ? "true" : "false"}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (
                  ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  move(event.key);
                } else if (
                  event.key === "Enter" &&
                  !(event.target as HTMLElement).closest(
                    "button:not(.otk-picker-option), a[href]",
                  )
                ) {
                  if (event.repeat) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const key = candidate();
                  if (key !== undefined) pick(key);
                } else if (
                  props.search && event.key.length === 1 && !event.ctrlKey &&
                  !event.metaKey && !event.altKey && event.target !== search
                ) {
                  search?.focus();
                }
              }}
            >
              {props.header}
              <Show when={props.search}>
                {(label) => (
                  <SearchField
                    frame={props.compact ? "picker" : undefined}
                    class="otk-picker-search"
                    inputRef={(element) => search = element}
                    label={label()}
                    title={props.compact ? label() : undefined}
                    placeholder={label()}
                    value={query()}
                    combobox={{
                      controls: id,
                      active: activeDescendant(),
                      expanded: opened(),
                    }}
                    onQuery={searchFor}
                  />
                )}
              </Show>
              {props.status}
              <VirtualList
                id={id}
                frameClass="otk-picker-list"
                class="otk-picker-groups"
                listRole="listbox"
                activeDescendant={props.search ? undefined : activeDescendant()}
                focusTarget={props.search ? undefined : (el) => {
                  list = el;
                }}
                label={props.label}
                keys={snapshot().keys}
                measurementKey={(key) => {
                  const row = snapshot().rows.get(key);
                  return row?.kind === "option"
                    ? JSON.stringify([
                      key,
                      row.label,
                      row.item?.description,
                      row.item?.unavailable,
                    ])
                    : key;
                }}
                pinned={pins()}
                samples={[
                  { role: "heading", class: "otk-picker-group-heading" },
                  {
                    role: "first-heading",
                    class: "otk-picker-group-heading is-first",
                  },
                  {
                    role: "option",
                    class: "otk-picker-estimate",
                  },
                  {
                    role: "description",
                    class: "otk-picker-estimate has-description",
                  },
                ]}
                role={(key) => {
                  const row = snapshot().rows.get(key);
                  return row?.kind === "heading"
                    ? row.first ? "first-heading" : "heading"
                    : row?.item?.description || row?.item?.unavailable
                    ? "description"
                    : "option";
                }}
                itemAttributes={(key) => {
                  const row = snapshot().rows.get(key);
                  return row?.kind === "option"
                    ? { role: "group", "aria-label": row.label }
                    : { role: "presentation" };
                }}
                control={(control) => {
                  window = control;
                }}
                render={(key) => {
                  return (
                    <Show when={snapshot().rows.get(key)}>
                      {(row) => {
                        if (row().kind === "heading") {
                          return (
                            <h3
                              class={`otk-control-label otk-picker-group-heading${
                                row().first ? " is-first" : ""
                              }`}
                              title={row().label}
                            >
                              {row().label}
                            </h3>
                          );
                        }
                        const item = () => row().item!;
                        const help = () =>
                          [
                            item().tooltip ?? props.optionTooltip?.(item()) ??
                              `${props.label} - select ${item().label}.`,
                            item().unavailable,
                          ].filter(Boolean).join(" ");
                        return (
                          <div
                            role="option"
                            {...tooltip(help())}
                            id={optionID(item().key)}
                            data-picker-key={item().key}
                            aria-disabled={item().unavailable
                              ? "true"
                              : undefined}
                            aria-posinset={row().position}
                            aria-setsize={row().size}
                            data-otk-selection="vertical"
                            {...selection({
                              kind: "selected",
                              selected: props.selected === item().key,
                              markSelected: !props.candidateMark,
                              candidate: props.candidateMark &&
                                candidate() === item().key,
                              highlighted: !props.candidateMark &&
                                candidate() === item().key,
                              class: `otk-picker-row${
                                item().unavailable ? " is-unavailable" : ""
                              }${
                                props.candidateMark &&
                                  props.selected === item().key
                                  ? " is-applied-choice"
                                  : ""
                              }`,
                            })}
                            onPointerMove={() => {
                              if (!item().unavailable) {
                                setHighlighted(item().key);
                              }
                            }}
                          >
                            <SelectionContent leading={item().leading}>
                              <button
                                type="button"
                                class="otk-picker-option"
                                disabled={!!item().unavailable}
                                {...tooltip(help())}
                                onFocus={(event) =>
                                  focusOption(item().key, event.currentTarget)}
                                onClick={() => pick(item().key)}
                              >
                                <span
                                  class="otk-picker-name"
                                  style={{ color: item().color }}
                                >
                                  <span class="otk-control-label">
                                    {item().label}
                                  </span>
                                  <Show when={item().description}>
                                    <small class="otk-control-label">
                                      {item().description}
                                    </small>
                                  </Show>
                                  <Show when={item().unavailable}>
                                    <small class="otk-control-label">
                                      {item().unavailable}
                                    </small>
                                  </Show>
                                </span>
                                {item().qualifier}
                                <Show when={item().tag}>
                                  <small class="otk-picker-tag">
                                    {item().tag}
                                  </small>
                                </Show>
                              </button>
                              <Show when={item().action}>
                                {(action) => (
                                  <button
                                    type="button"
                                    class="otk-picker-action otk-icon-button"
                                    disabled={!!item().unavailable}
                                    aria-label={action().label}
                                    {...tooltip(
                                      action().tooltip ?? action().label,
                                    )}
                                    onClick={() => action().run()}
                                    onFocus={(event) =>
                                      focusOption(
                                        item().key,
                                        event.currentTarget,
                                      )}
                                  >
                                    {action().content}
                                  </button>
                                )}
                              </Show>
                            </SelectionContent>
                          </div>
                        );
                      }}
                    </Show>
                  );
                }}
              />
              <Show
                when={!props.loading && !props.error && !snapshot().items.size}
              >
                <p class="otk-picker-empty">
                  {query() ? "No matches." : "No options available."}
                </p>
              </Show>
              <Show
                when={props.error && !props.loading &&
                  props.status === undefined}
              >
                <p class="otk-picker-empty">Choices unavailable</p>
              </Show>
              <Show when={props.footer}>
                <div class="otk-picker-footer">{props.footer}</div>
              </Show>
            </div>
          }
        >
          {props.replacement}
        </Show>
      </Show>
    </Popover>
  );
}
