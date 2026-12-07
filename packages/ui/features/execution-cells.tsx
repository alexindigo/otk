// SPDX-License-Identifier: LGPL-3.0-only
import { templateLabel } from "@otk/client";
import { instanceLabel } from "@otk/protocol";
import type {
  DesiredExecution,
  ExecutionProfile,
  ExecutionSetting,
  ProgramContainerAction,
  ProgramTemplate,
  PublicFailure,
} from "@otk/protocol";
import { Show } from "solid-js";
import ActionButton from "../components/ActionButton.tsx";
import ExecutionStatus from "../components/ExecutionStatus.tsx";
import Select from "../components/Select.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";

export function ExecutionButton(
  props: {
    label: string;
    help: string;
    enabled?(): boolean;
    run(): void | Promise<void>;
  },
) {
  const { commands } = useCommandPorts();
  const action = ownedAction(props.help, () => props.run(), {
    enabled: () => props.enabled?.() ?? true,
  });
  return (
    <ActionButton
      class="otk-action-compact"
      action={commands.control(action.commandId, undefined, {
        target: { label: props.label },
        shown: () => true,
        unshown: props.help,
        recovery: "Try again.",
      })}
    >
      {props.label}
    </ActionButton>
  );
}

export function executionLabel(
  target: DesiredExecution,
  templates: readonly ProgramTemplate[],
) {
  return target.mode === "host"
    ? "Host"
    : `Container: ${templateLabel(templates, target.template)}`;
}

export function ExecutionPicker(props: {
  setting: ExecutionSetting;
  templates: readonly ProgramTemplate[];
  inherit?: string;
  readonly?: boolean;
  unsettled?: boolean;
  onChange(setting: ExecutionSetting): void;
}) {
  const value = () =>
    props.setting.mode === "container"
      ? `container:${props.setting.template}`
      : props.setting.mode;
  const options = () => {
    const rows = props.templates.flatMap((template) =>
      "error" in template ? [] : [{
        value: `container:${template.name}`,
        label: `Container: ${template.label}`,
      }]
    );
    const setting = props.setting;
    if (
      setting.mode === "container" && !rows.some((row) => row.value === value())
    ) {
      rows.push({ value: value(), label: `Container: ${setting.template}` });
    }
    return [
      ...(props.inherit !== undefined
        ? [{
          value: "inherit",
          label: "Same as program",
          detail: props.inherit,
        }]
        : []),
      { value: "host", label: "Host" },
      ...rows,
    ];
  };
  return (
    <Select
      label="New sessions run on"
      containerClass="otk-execution-picker"
      value={value()}
      options={options()}
      readonly={props.readonly}
      unsettled={props.unsettled}
      onValue={(value) =>
        props.onChange(
          value === "host" || value === "inherit" ? { mode: value } : {
            mode: "container",
            template: value.slice("container:".length),
          },
        )}
    />
  );
}

export const sessionCount = (count: number) =>
  `${count} ${count === 1 ? "session" : "sessions"}`;

export function ProfileStatus(
  props: {
    profile?: ExecutionProfile;
    project?: { id: string; name: string };
    name?: boolean;
  },
) {
  return (
    <Show when={props.profile}>
      {(profile) => {
        const name = () =>
          props.name && profile().instance
            ? instanceLabel(undefined, profile())
            : undefined;
        return (
          <>
            <Show when={name()}>
              {(name) => (
                <div class="otk-control-label" title={name()}>{name()}</div>
              )}
            </Show>
            <ExecutionStatus
              status={profile().status}
              meta={profile().status === "not-started"
                ? "Starts with the first new session"
                : profile().fact ?? (props.project
                  ? `${
                    sessionCount(
                      profile().projectSessions?.[props.project.id] ?? 0,
                    )
                  } of ${props.project.name}`
                  : sessionCount(profile().sessions))}
            />
          </>
        );
      }}
    </Show>
  );
}

export function ProfileActions(props: {
  profile: ExecutionProfile;
  connected: boolean;
  control(
    action: "start" | "stop",
    target: ProgramContainerAction,
  ): Promise<void>;
  details?(failure: PublicFailure): void;
}) {
  const { commands } = useCommandPorts();
  const action = () => {
    switch (props.profile.status) {
      case "not-started":
      case "stopped":
      case "error":
        return "start";
      case "running":
      case "reconnecting":
        return "stop";
    }
  };
  const label = () =>
    action() === "stop"
      ? "Stop"
      : props.profile.status === "error"
      ? "Retry"
      : "Start";
  const run = ownedAction("Control execution container", () => {
    const value = action();
    if (!value) return;
    const profile = props.profile;
    return props.control(
      value,
      profile.instance
        ? { instance: profile.instance }
        : { scope: profile.scope },
    );
  }, {
    enabled: () => props.connected && !!action() && props.profile.controls,
  });
  return (
    <>
      <Show when={props.details && props.profile.failure}>
        {(failure) => (
          <ExecutionButton
            label="Details"
            help="Show container failure details"
            run={() => props.details?.(failure())}
          />
        )}
      </Show>
      <Show when={action() && props.profile.controls}>
        <ActionButton
          class="otk-action-compact otk-action-surfaced"
          action={commands.control(run.commandId, undefined, {
            target: { label: instanceLabel(undefined, props.profile) },
            shown: () => true,
            unshown: "The container did not change state.",
            recovery: "Check the container status and try again.",
          })}
        >
          {label()}
        </ActionButton>
      </Show>
    </>
  );
}

export function ProfileTemplateChanges(props: {
  profile: ExecutionProfile;
  connected: boolean;
  apply(instance: string): Promise<void>;
}) {
  const diff = () => props.profile.templateChanged?.join(", ");
  return (
    <>
      <span
        class="otk-control-label"
        title={props.profile.templateError ?? diff()}
      >
        {props.profile.templateError ?? diff()}
      </span>
      <Show when={diff() && props.profile.instance && props.profile.controls}>
        <ExecutionButton
          label="Apply template changes (restarts the container)"
          help="Apply template changes"
          enabled={() =>
            props.connected &&
            (props.profile.status === "running" ||
              props.profile.status === "stopped" ||
              props.profile.status === "error")}
          run={() => props.apply(props.profile.instance!)}
        />
      </Show>
    </>
  );
}
