// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { choicePaint, unsettled } from "./Unsettled.tsx";
import "./PreferenceControls.css" with { type: "text" };
import { createUniqueId, type Element, For, onCleanup, Show } from "solid-js";
import type { ActionControl, ActionOutcome } from "@otk/client";
import {
  type PreferenceKey,
  type PreferenceRegistry,
  type Preferences,
  preferences,
  preferenceToggleValue,
} from "@otk/protocol";
import { ownedAction, useOperationReporter } from "../keyboard/context.tsx";
import Select from "./Select.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import Checkbox from "./Checkbox.tsx";
import ActionButton from "./ActionButton.tsx";
import { nativeAttributes } from "./native-attributes.ts";

export interface PreferenceControlsProps {
  prefs: Preferences;
  ready: boolean;
  registry?: PreferenceRegistry;
  status?(key: PreferenceKey): string | undefined;
  onSet(key: PreferenceKey, value: Preferences[PreferenceKey]): Promise<void>;
}

/** A segment owns its selection face; activation may be local or a command. */
export function ExclusiveSegment(props: {
  selected: boolean;
  vertical?: boolean;
  class?: string;
  label?: string;
  tooltip?: string;
  themeChoice?: string;
  action?: ActionControl;
  onActionFeedback?(outcome: Exclude<ActionOutcome, { kind: "shown" }>): void;
  onChoose?(): void;
  children: Element;
}): Element {
  const state = () =>
    selection({
      selected: props.selected,
      kind: "pressed",
      class: props.class,
    });
  const native = nativeAttributes(state);
  return (
    <Show
      when={props.action}
      fallback={
        <button
          data-theme-choice={props.themeChoice}
          type="button"
          aria-label={props.label}
          data-otk-selection={props.vertical ? "vertical" : "horizontal"}
          ref={native.ref}
          {...native.attributes}
          {...tooltip(props.tooltip)}
          onClick={props.onChoose}
        >
          <SelectionContent>{props.children}</SelectionContent>
        </button>
      }
    >
      {(action) => (
        <ActionButton
          action={action()}
          label={props.label}
          tooltip={props.tooltip}
          attributes={{
            "data-theme-choice": props.themeChoice,
            "data-otk-selection": props.vertical ? "vertical" : "horizontal",
          }}
          selection={state()}
          onFeedback={props.onActionFeedback}
        >
          <SelectionContent>{props.children}</SelectionContent>
        </ActionButton>
      )}
    </Show>
  );
}

/** Shared segmented preference presentation; callers supply selection and intent. */
export function PreferenceSegments<T extends string>(props: {
  label: string;
  description?: string;
  value: unknown;
  options: readonly { value: T; label: string }[];
  onValue(value: T): void;
}): Element {
  return (
    <>
      <span class="otk-control-label" title={props.label}>{props.label}</span>
      <div
        class="otk-preference-segments"
        role="group"
        aria-label={props.label}
      >
        <For each={props.options}>
          {(option) => (
            <ExclusiveSegment
              selected={props.value === option.value}
              tooltip={`${props.label} - apply ${option.label} now.${
                props.description ? ` ${props.description}` : ""
              }`}
              onChoose={() => props.onValue(option.value)}
            >
              {option.label}
            </ExclusiveSegment>
          )}
        </For>
      </div>
    </>
  );
}

/** A Settings toggle reflects its published value, not the browser's intent. */
export function SettingsToggle(props: {
  label: string;
  note?: string;
  name?: string;
  tooltip: string;
  checked: boolean;
  disabled?: boolean;
  unsettled?: boolean;
  role?: "switch";
  onChange(value: boolean, restore: () => void): void;
}): Element {
  const paint = () => unsettled(choicePaint(!!props.unsettled));
  const id = `settings-toggle-${createUniqueId()}`;
  return (
    <label
      class={["otk-preference-toggle", paint()?.class]}
      aria-busy={paint()?.["aria-busy"]}
      style={paint()?.style}
    >
      <Checkbox
        name={props.name}
        role={props.role}
        aria-labelledby={props.note ? id : undefined}
        aria-describedby={props.note ? `${id}-note` : undefined}
        tooltip={props.tooltip}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => {
          const field = event.currentTarget;
          const value = field.checked;
          const restore = () => field.checked = props.checked;
          restore();
          props.onChange(value, restore);
        }}
      />
      <span class="otk-control-label" id={props.note ? id : undefined}>
        {props.label}
      </span>
      <Show when={props.note}>
        <span class="otk-preference-toggle-note otk-muted" id={`${id}-note`}>
          {props.note}
        </span>
      </Show>
    </label>
  );
}

/** The browser owns native intent, never an optimistic preference snapshot. */
export default function PreferenceControls(
  props: PreferenceControlsProps & {
    group?: string;
    firstRow?: Element;
    children?: Element;
  },
): Element {
  const report = useOperationReporter();
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  const set = ownedAction(
    "preference.set",
    (input: { key: PreferenceKey; value: Preferences[PreferenceKey] }) => {
      if (!props.ready) throw new Error("Preferences are not ready yet");
      return props.onSet(input.key, input.value);
    },
    {
      arguments: {
        type: "object",
        properties: { key: { type: "string" }, value: { type: "unknown" } },
      },
    },
  );
  const change = (
    key: PreferenceKey,
    value: Preferences[PreferenceKey],
    restore?: () => void,
  ) => {
    void set({ key, value }).catch((failure: unknown) => {
      report(failure, { actionLabel: "Saving preferences" });
    }).finally(() => {
      if (alive) restore?.();
    });
  };
  const rows = () => {
    const registry = props.registry ?? preferences;
    return props.group ? registry.settings(props.group) : registry.display();
  };
  return (
    <div class="otk-preference-controls">
      <fieldset>
        <Show when={props.firstRow}>
          {(row) => <div class="otk-preference-control">{row()}</div>}
        </Show>
        <For each={rows()} keyed={(row) => row.key}>
          {(row) => {
            const control = () =>
              (props.group ? row().settings! : row().display!).control;
            const options = () => {
              const value = control();
              return value.kind !== "toggle" ? value.options : [];
            };
            return (
              <div class="otk-preference-control">
                <Show
                  when={control().kind === "toggle"}
                  fallback={
                    <>
                      <Show
                        when={control().kind === "segmented"}
                        fallback={
                          <>
                            <span class="otk-control-label" title={row().label}>
                              {row().label}
                            </span>
                            <Select
                              containerClass="otk-preference-select"
                              label={row().label}
                              tooltip={[
                                `${row().label} - open the choices.`,
                                row().description,
                              ].filter(Boolean).join(" ")}
                              name={row().key}
                              aria-label={row().label}
                              value={String(props.prefs[row().key])}
                              options={options()}
                              onValue={(value) => change(row().key, value)}
                            />
                          </>
                        }
                      >
                        <PreferenceSegments
                          label={row().label}
                          description={row().description}
                          value={props.prefs[row().key]}
                          options={options()}
                          onValue={(value) => change(row().key, value)}
                        />
                      </Show>
                    </>
                  }
                >
                  <SettingsToggle
                    name={row().key}
                    label={row().label}
                    tooltip={[
                      row().description ??
                        `${row().label} - turn this setting on or off.`,
                      props.status?.(row().key),
                    ].filter(Boolean).join(" ")}
                    checked={props.prefs[row().key] ===
                      preferenceToggleValue(control(), true)}
                    onChange={(checked, restore) =>
                      change(
                        row().key,
                        preferenceToggleValue(control(), checked),
                        restore,
                      )}
                  />
                </Show>
              </div>
            );
          }}
        </For>
        {props.children}
      </fieldset>
    </div>
  );
}
