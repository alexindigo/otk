// SPDX-License-Identifier: LGPL-3.0-only
import {
  canResumeDrain,
  canUpgradeAndDrain,
  drainBlockedHint,
  drainRowText,
  hasDrainDetails,
  hasLiveDrain,
  isDrainMissingModels,
  templateLabel,
} from "@otk/client";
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
import type { ButtonAppearance } from "../components/button-appearance.ts";
import ExecutionStatus, {
  effectiveExecutionStatus,
} from "../components/ExecutionStatus.tsx";
import Select from "../components/Select.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";
import "./execution-cells.css" with { type: "text" };

export function ExecutionButton(
  props: {
    label: string;
    help: string;
    appearance?: ButtonAppearance;
    surfaced?: boolean;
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
      class={props.surfaced
        ? "otk-action-compact otk-action-surfaced"
        : "otk-action-compact"}
      appearance={props.appearance}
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
    onOpenDrain?(profile: ExecutionProfile): void;
  },
) {
  return (
    <Show when={props.profile}>
      {(profile) => {
        const name = () =>
          props.name && profile().instance
            ? instanceLabel(undefined, profile())
            : undefined;
        const effective = () =>
          effectiveExecutionStatus(profile().status, profile().drain);
        const blocked = () => effective() === "drain-blocked";
        const meta = () => {
          const current = profile();
          if (current.staged) {
            return current.drain?.state === "failed"
              ? "Upgrade failed"
              : "Starting upgrade...";
          }
          if (current.status === "not-started") {
            return "Starts with the first new session";
          }
          return current.fact ?? (props.project
            ? `${
              sessionCount(
                current.projectSessions?.[props.project.id] ?? 0,
              )
            } of ${props.project.name}`
            : sessionCount(current.sessions));
        };
        return (
          <>
            <Show when={name() || profile().generation !== undefined}>
              <div class="otk-execution-identity">
                <Show when={name()}>
                  {(label) => (
                    <span class="otk-control-label" title={label()}>
                      {label()}
                    </span>
                  )}
                </Show>
                <Show when={profile().generation !== undefined}>
                  <span class="otk-execution-gen">
                    Gen {profile().generation}
                  </span>
                </Show>
              </div>
            </Show>
            <ExecutionStatus
              status={effective()}
              meta={meta()}
              help={blocked() && props.onOpenDrain
                ? "Container upgrade needs attention - click to view missing models and actions."
                : undefined}
              onClick={blocked() && props.onOpenDrain
                ? () => props.onOpenDrain?.(profile())
                : undefined}
            />
          </>
        );
      }}
    </Show>
  );
}

export function ProfileDrainStatus(props: {
  profile: ExecutionProfile;
}) {
  const drain = () => props.profile.drain;
  const text = () => {
    const current = drain();
    return current ? drainRowText(current) : undefined;
  };
  const hint = () => drainBlockedHint(drain());
  const alert = () =>
    isDrainMissingModels(drain()) || drain()?.state === "failed";
  return (
    <Show when={text() || hint() || drain()?.warning}>
      <div class="otk-execution-drain" role="status">
        <Show when={text()}>
          {(value) => (
            <span
              class={drain()?.state === "failed"
                ? "otk-execution-drain-alert"
                : "otk-execution-drain-text"}
            >
              {value()}
            </span>
          )}
        </Show>
        <Show when={hint()}>
          {(value) => (
            <span
              class={alert()
                ? "otk-execution-drain-alert"
                : "otk-execution-drain-text"}
            >
              {value()}
            </span>
          )}
        </Show>
        <Show when={drain()?.warning}>
          {(warning) => (
            <span class="otk-execution-drain-warning">{warning()}</span>
          )}
        </Show>
      </div>
    </Show>
  );
}

export function ProfileActions(props: {
  profile: ExecutionProfile;
  connected: boolean;
  hasCurrentTarget?: boolean;
  control(
    action: "start" | "stop",
    target: ProgramContainerAction,
  ): Promise<void>;
  drain?(instance: string): Promise<void>;
  cancelDrain?(instance: string): Promise<void>;
  onOpenDrain?(profile: ExecutionProfile): void;
  details?(failure: PublicFailure): void;
}) {
  const { commands } = useCommandPorts();
  const action = () => {
    if (props.profile.staged) return undefined;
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
  const canCancel = () =>
    !!props.cancelDrain &&
    !!props.profile.instance &&
    props.profile.controls &&
    hasLiveDrain(props.profile.drain) &&
    props.profile.drain?.role === "source";
  const canResume = () =>
    !!props.drain &&
    canResumeDrain(props.profile, !!props.hasCurrentTarget);
  const showDrainDetails = () =>
    !!props.onOpenDrain && hasDrainDetails(props.profile.drain);
  return (
    <>
      <Show when={showDrainDetails()}>
        <ExecutionButton
          label="Details"
          help="Show container drain details"
          run={() => props.onOpenDrain?.(props.profile)}
        />
      </Show>
      <Show when={canCancel()}>
        <ExecutionButton
          label="Cancel drain"
          help="Cancel active container drain"
          surfaced
          enabled={() => props.connected}
          run={() => props.cancelDrain!(props.profile.instance!)}
        />
      </Show>
      <Show when={canResume()}>
        <ExecutionButton
          label="Resume drain"
          help="Drain remaining sessions into the current container"
          surfaced
          enabled={() => props.connected}
          run={() => props.drain!(props.profile.instance!)}
        />
      </Show>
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
  isCurrent?: boolean;
  apply(instance: string): Promise<void>;
  upgrade?(instance: string): Promise<void>;
}) {
  const diff = () => props.profile.templateChanged?.join(", ");
  const liveDrain = () => hasLiveDrain(props.profile.drain);
  const canUpgrade = () =>
    !!props.upgrade && canUpgradeAndDrain(props.profile, !!props.isCurrent);
  return (
    <>
      <span
        class="otk-control-label"
        title={props.profile.templateError ?? diff()}
      >
        {props.profile.templateError ?? diff()}
      </span>
      <Show when={canUpgrade()}>
        <ExecutionButton
          label="Upgrade & drain"
          help="Start a new container generation and drain sessions as they go idle"
          appearance="primary"
          enabled={() => props.connected}
          run={() => props.upgrade!(props.profile.instance!)}
        />
      </Show>
      <Show
        when={diff() && !props.profile.staged && !liveDrain() &&
          props.profile.instance && props.profile.controls}
      >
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
