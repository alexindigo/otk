// SPDX-License-Identifier: LGPL-3.0-only
import {
  drainCountsText,
  hasLiveDrain,
  isDrainMissingModels,
} from "@otk/client";
import type {
  ContainerDrainSummary,
  ExecutionProfileStatus,
} from "@otk/protocol";
import { For, Show } from "solid-js";
import ActionButton from "../components/ActionButton.tsx";
import ExecutionStatus, {
  effectiveExecutionStatus,
} from "../components/ExecutionStatus.tsx";
import { dialogAction } from "../components/surface/dialog-action.ts";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import "./container-drain-dialog.css" with { type: "text" };

export interface ContainerDrainDialogInput {
  name: string;
  generation?: number;
  status?: ExecutionProfileStatus;
  drain: ContainerDrainSummary;
  liveDrain?(): ContainerDrainSummary | undefined;
  connected?(): boolean;
  onOpenSettings?(): void | Promise<void>;
  onCancelDrain?(): void | Promise<void>;
}

export function registerContainerDrainDialog(dialogs: DialogRegistry): void {
  dialogs.register<ContainerDrainDialogInput>({
    id: "container-drain",
    size: "form",
    title: "Container upgrade needs attention",
    component: ContainerDrainDialogBody,
    actions: ContainerDrainDialogActions,
  });
}

function drainExplanation(drain: ContainerDrainSummary): string {
  if (drain.state === "failed") {
    return "The container upgrade did not complete. Sessions on the previous container were kept untouched.";
  }
  if (isDrainMissingModels(drain)) {
    return drain.role === "target"
      ? "Sessions are waiting to move to this container because required models are not available here yet. Sign in on this container in Settings to continue draining automatically."
      : "Some sessions are held back on this container because their models are not available on the new container. Sign in on the new container in Settings, switch models, or cancel the drain.";
  }
  if (drain.blocked > 0) {
    return "Some sessions are held back until the items below are resolved.";
  }
  return "Sessions are moving to the new container as each conversation goes idle.";
}

function ContainerDrainDialogBody(
  props: DialogProps<ContainerDrainDialogInput>,
) {
  const drain = () => props.input.liveDrain?.() ?? props.input.drain;
  const displayStatus = () =>
    effectiveExecutionStatus(props.input.status ?? "running", drain());
  return (
    <div class="otk-drain-dialog">
      <div class="otk-drain-dialog-head">
        <div class="otk-drain-dialog-identity">
          <strong class="otk-control-label" title={props.input.name}>
            {props.input.name}
          </strong>
          <Show when={props.input.generation !== undefined}>
            <span class="otk-drain-dialog-gen">
              Gen {props.input.generation}
            </span>
          </Show>
        </div>
        <ExecutionStatus
          status={displayStatus()}
          meta={drain().role === "target"
            ? "New container"
            : "Previous container"}
        />
      </div>

      <p class="otk-drain-dialog-copy">{drainExplanation(drain())}</p>

      <div class="otk-drain-dialog-counts" role="status">
        <span class="otk-drain-dialog-counts-label">Progress</span>
        <span class="otk-drain-dialog-counts-value">
          {drainCountsText(drain())}
        </span>
      </div>

      <Show when={drain().missingModels?.length}>
        <section
          class="otk-drain-dialog-section"
          aria-label="Missing models"
        >
          <h3 class="otk-drain-dialog-heading">
            {drain().role === "target"
              ? "Missing on this container"
              : "Missing on new container"}
          </h3>
          <ul class="otk-drain-dialog-list">
            <For each={drain().missingModels ?? []} keyed={(model) => model}>
              {(model) => (
                <li class="otk-drain-dialog-item">
                  <code>{model()}</code>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>

      <Show when={drain().blockedReason}>
        {(reason) => (
          <section
            class="otk-drain-dialog-section"
            aria-label="Holdback reason"
          >
            <h3 class="otk-drain-dialog-heading">Reason</h3>
            <p class="otk-drain-dialog-note">{reason()}</p>
          </section>
        )}
      </Show>

      <Show when={drain().warning}>
        {(warning) => (
          <section class="otk-drain-dialog-section" aria-label="Warning">
            <h3 class="otk-drain-dialog-heading">Warning</h3>
            <p class="otk-drain-dialog-note">{warning()}</p>
          </section>
        )}
      </Show>

      <Show when={drain().error}>
        {(error) => (
          <section class="otk-drain-dialog-section" aria-label="Error">
            <h3 class="otk-drain-dialog-heading">Error</h3>
            <p class="otk-drain-dialog-error">{error()}</p>
          </section>
        )}
      </Show>
    </div>
  );
}

function ContainerDrainDialogActions(
  props: DialogProps<ContainerDrainDialogInput>,
) {
  const drain = () => props.input.liveDrain?.() ?? props.input.drain;
  const connected = () => props.input.connected?.() ?? true;
  return (
    <div class="otk-drain-dialog-actions">
      <div class="otk-drain-dialog-actions-lead">
        <Show when={props.input.onOpenSettings}>
          <ActionButton
            class="otk-pill"
            appearance="primary"
            tooltip="Open Settings to sign in on the new container or manage programs."
            action={dialogAction(async () => {
              props.close();
              await props.input.onOpenSettings?.();
            })}
          >
            Open Settings
          </ActionButton>
        </Show>
        <Show when={hasLiveDrain(drain()) && props.input.onCancelDrain}>
          <ActionButton
            class="otk-pill otk-action-surfaced"
            tooltip="Cancel the active container drain and leave remaining sessions where they run."
            action={dialogAction(async () => {
              if (!connected()) return;
              await props.input.onCancelDrain?.();
              props.close();
            })}
          >
            Cancel drain
          </ActionButton>
        </Show>
      </div>
      <ActionButton
        class="otk-pill"
        tooltip="Close this dialog."
        ref={props.initialFocus}
        action={dialogAction(props.close)}
      >
        Close
      </ActionButton>
    </div>
  );
}
