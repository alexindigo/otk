// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ProgramContainer,
  ProgramContainerSettings,
  ProgramTemplate,
} from "@otk/protocol";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import Select from "../components/Select.tsx";
import ActionButton from "../components/ActionButton.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";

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
  "not-started": "Not started",
  starting: "Starting",
  running: "Running",
  restarting: "Restarting",
  stopping: "Stopping",
  stopped: "Stopped",
  "needs-recovery": "Needs recovery",
  error: "Error",
} as const;

export function OtherContainerSettings(props: {
  settings: ProgramContainerSettings;
  ready: boolean;
  onChange(setting: ProgramContainer): void;
  onAction(action: "start" | "stop"): Promise<void>;
}) {
  const { commands } = useCommandPorts();
  const start = ownedAction("Start container", () => props.onAction("start"), {
    enabled: () => props.ready,
  });
  const stop = ownedAction("Stop container", () => props.onAction("stop"), {
    enabled: () => props.ready,
  });
  const startControl = commands.control(start.commandId, undefined, {
    target: { label: "Other's container" },
    shown: () => props.settings.status === "running",
    unshown: "Other's container is not running.",
    recovery: "Check the container status before trying Start again.",
  });
  const stopControl = commands.control(stop.commandId, undefined, {
    target: { label: "Other's container" },
    shown: () => props.settings.status === "stopped",
    unshown: "Other's container is not stopped.",
    recovery: "Check the container status before trying Stop again.",
  });
  return (
    <section class="otk-project-settings" aria-label="Programs">
      <h2>Programs</h2>
      <article class="otk-sidecar-card" aria-label="Other">
        <header>
          <h3>Other</h3>
        </header>
        <SettingsToggle
          label="Run in a container"
          tooltip="Choose where Other's new sessions run."
          role="switch"
          checked={props.settings.setting.container}
          disabled={!props.ready}
          onChange={(container) =>
            props.onChange({ ...props.settings.setting, container })}
        />
        <Select
          label="Container template"
          tooltip="Choose the template for Other's container."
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
        <Show
          when={props.settings.restartRequired || props.settings.livePlacement}
        >
          <p>
            {props.settings.livePlacement
              ? "Applies to new sessions"
              : props.settings.controls && props.settings.setting.container
              ? "The existing profile keeps its launch snapshot"
              : "Takes effect after restart"}
          </p>
        </Show>
        <Show when={props.settings.status}>
          {(status) => (
            <div class="otk-preference-control">
              <span role="status">Container: {states[status()]}</span>
              <Show when={props.settings.controls && status() === "running"}>
                <ActionButton action={stopControl}>
                  Stop
                </ActionButton>
              </Show>
              <Show
                when={props.settings.controls &&
                  ["not-started", "stopped", "needs-recovery", "error"]
                    .includes(status())}
              >
                <ActionButton action={startControl}>
                  Start
                </ActionButton>
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.settings.error}>
          {(error) => <p role="alert">{error()}</p>}
        </Show>
      </article>
    </section>
  );
}
