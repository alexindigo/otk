// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ProgramContainer,
  ProgramContainerSettings,
  ProgramTemplate,
} from "@otk/protocol";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import Select from "../components/Select.tsx";

export function ContainerTemplates(
  props: { templates: readonly ProgramTemplate[] },
) {
  return (
    <section class="otk-project-settings" aria-label="Templates">
      <h2>Templates</h2>
      <For each={props.templates} keyed={(template) => template.name}>
        {(template) => {
          const label = () => {
            const value = template();
            return "error" in value ? value.name : value.label;
          };
          const details = () => {
            const value = template();
            return "error" in value ? <p>{value.error}</p> : (
              <>
                <p>
                  <code>{value.name}</code>
                </p>
                <p>
                  OpenCode {value.opencode}
                  {value.claude ? `, Claude Code ${value.claude}` : ""}
                </p>
                <p>Network: {value.network}</p>
                <p>Mounts: {value.mounts.join(", ")}</p>
              </>
            );
          };
          return (
            <article class="otk-sidecar-card">
              <header>
                <h3 class="otk-control-label" title={label()}>{label()}</h3>
              </header>
              {details()}
            </article>
          );
        }}
      </For>
    </section>
  );
}

const states = {
  starting: "Starting",
  running: "Running",
  restarting: "Restarting",
  error: "Error",
} as const;

export function OtherContainerSettings(props: {
  settings: ProgramContainerSettings;
  ready: boolean;
  onChange(setting: ProgramContainer): void;
}) {
  return (
    <section class="otk-project-settings" aria-label="Programs">
      <h2>Programs</h2>
      <article class="otk-sidecar-card" aria-label="Other">
        <header>
          <h3>Other</h3>
        </header>
        <SettingsToggle
          label="Run in a container"
          tooltip="Run Other's projects in a container after restarting OTK."
          role="switch"
          checked={props.settings.setting.container}
          disabled={!props.ready}
          onChange={(container) =>
            props.onChange({ ...props.settings.setting, container })}
        />
        <Select
          label="Container template"
          tooltip="Choose the template to use after restarting OTK."
          value={props.settings.setting.template}
          options={props.settings.templates.flatMap((template) =>
            "error" in template
              ? []
              : [{ value: template.name, label: template.label }]
          )}
          readonly={!props.settings.setting.container || !props.ready}
          onValue={(template) =>
            props.onChange({ ...props.settings.setting, template })}
        />
        <Show when={props.settings.restartRequired}>
          <p>Takes effect after restart</p>
        </Show>
        <Show when={props.settings.status}>
          {(status) => <p role="status">Container: {states[status()]}</p>}
        </Show>
        <Show when={props.settings.error}>
          {(error) => <p role="alert">{error()}</p>}
        </Show>
      </article>
    </section>
  );
}
