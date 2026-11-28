// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { errorFeedback, type FailureValue, failureValue } from "@otk/client";
import "./PreferenceControls.css" with { type: "text" };
import { createSignal, type Element, For, onCleanup, Show } from "solid-js";
import {
  type PreferenceKey,
  type PreferenceRegistry,
  type Preferences,
  preferences,
  preferenceToggleValue,
} from "@otk/protocol";
import { ownedAction } from "../keyboard/context.tsx";
import FieldFeedback from "./FieldFeedback.tsx";
import Select from "./Select.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import Checkbox from "./Checkbox.tsx";

export interface PreferenceControlsProps {
  prefs: Preferences;
  ready: boolean;
  registry?: PreferenceRegistry;
  onSet(key: PreferenceKey, value: Preferences[PreferenceKey]): Promise<void>;
}

/** A Settings toggle reflects its published value, not the browser's intent. */
export function SettingsToggle(props: {
  label: string;
  name?: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  role?: "switch";
  onChange(value: boolean, restore: () => void): void;
}): Element {
  return (
    <label class="otk-preference-toggle">
      <Checkbox
        name={props.name}
        role={props.role}
        tooltip={props.description ??
          `${props.label} - turn this setting on or off.`}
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
      <span class="otk-control-label">
        {props.label}
      </span>
    </label>
  );
}

/** The browser owns native intent, never an optimistic preference snapshot. */
export default function PreferenceControls(
  props: PreferenceControlsProps & { group?: string; children?: Element },
): Element {
  const [error, setError] = createSignal<FailureValue>("");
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
    setError("");
    void set({ key, value }).catch((failure: unknown) => {
      if (alive) {
        setError(failureValue(failure, { actionLabel: "Saving preferences" }));
      }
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
                      <span class="otk-control-label" title={row().label}>
                        {row().label}
                      </span>
                      <Show
                        when={control().kind === "segmented"}
                        fallback={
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
                        }
                      >
                        <div
                          class="otk-preference-segments"
                          role="group"
                          aria-label={row().label}
                        >
                          <For each={options()}>
                            {(option) => (
                              <button
                                type="button"
                                data-otk-selection="horizontal"
                                {...selection({
                                  selected:
                                    props.prefs[row().key] === option.value,
                                  kind: "pressed",
                                })}
                                {...tooltip(
                                  `${row().label} - apply ${option.label} now.${
                                    row().description
                                      ? ` ${row().description}`
                                      : ""
                                  }`,
                                )}
                                onClick={() => change(row().key, option.value)}
                              >
                                <SelectionContent>
                                  {option.label}
                                </SelectionContent>
                              </button>
                            )}
                          </For>
                        </div>
                      </Show>
                    </>
                  }
                >
                  <SettingsToggle
                    name={row().key}
                    label={row().label}
                    description={row().description}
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
      <FieldFeedback
        action
        feedback={errorFeedback(error())}
      />
    </div>
  );
}
