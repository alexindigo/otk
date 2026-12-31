// SPDX-License-Identifier: LGPL-3.0-only
import { For, onCleanup, Show } from "solid-js";
import {
  type ActionControl,
  remaining,
  type TargetCapabilityKey,
  type TargetFormDraft,
  type TargetSettingsView,
} from "@otk/client";
import type { FormValue, TargetScope } from "@otk/protocol";
import ActionButton from "../components/ActionButton.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";
import Form, { FormInput, FormSelect } from "../components/Form.tsx";
import FormField from "../components/FormField.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import TimeText from "../components/TimeText.tsx";
import { afterFocusLayout } from "../keyboard/focus.ts";
import { sidebarTime } from "../state/sidebar-time.ts";
import {
  revealTargetEditor,
  revealTargetIssue,
} from "./target-settings-reveal.ts";

export default function TargetSettings(props: {
  settings: TargetSettingsView | undefined;
  onEditDraft(
    patch: Partial<Pick<TargetFormDraft, "id" | "label" | "mode">>,
  ): void;
  onSelectProvider(kind: string): void;
  onSelectPreset(id: string): void;
  onFieldText(key: string, text: string): void;
  onFieldValue(key: string, value?: FormValue): void;
  onFieldChoice(key: string, value: string): void;
  onFieldCustomText(key: string, text: string): void;
  onFieldAddCustom(key: string): void;
  onSetCapability(key: TargetCapabilityKey, value: boolean): void;
  editAction(id: string): ActionControl;
  cancelEditAction: ActionControl;
  customizeAction: ActionControl;
  refreshDiscoveryAction: ActionControl;
  onSave(): Promise<boolean>;
  removeAction(id: string): ActionControl;
  destroyForkAction(id: string): ActionControl;
  onGrant(scope: TargetScope, targetID: string, granted: boolean): void;
}) {
  const now = sidebarTime(30_000);
  let editorSection: HTMLElement | undefined;
  const fieldElements = new Map<string, HTMLElement>();
  return (
    <section class="otk-project-settings" aria-label="Targets">
      <header>
        <h2>Targets</h2>
        <p>
          Compute targets exposed live to containers over{" "}
          <code>otk-target</code> with zero restart.
        </p>
      </header>
      <Show when={props.settings}>
        {(settings) => (
          <>
            <section class="otk-sidecar-card" aria-label="Configured targets">
              <header>
                <h3>Configured targets</h3>
              </header>
              <Show when={!settings().targets.length}>
                <p>No compute targets configured.</p>
              </Show>
              <For
                each={settings().targets}
                keyed={(target) => target.id}
              >
                {(target) => (
                  <article
                    class="otk-sidecar-card"
                    data-target-row={target().id}
                    data-editing={settings().draft.editingID === target().id
                      ? "true"
                      : undefined}
                    aria-label={target().label}
                  >
                    <div class="otk-control-row">
                      <strong class="otk-control-label">
                        {target().label}
                      </strong>
                      <span class="otk-control-label">
                        <code>{target().id}</code>
                      </span>
                      <ActionButton
                        action={props.editAction(target().id)}
                        tooltip={`Edit ${target().label} configuration.`}
                        busy={!settings().connected || target().removing}
                        onShown={() =>
                          afterFocusLayout(() =>
                            revealTargetEditor(editorSection)
                          )}
                      >
                        Edit
                      </ActionButton>
                      <ActionButton
                        action={props.removeAction(target().id)}
                        tooltip={`Remove ${target().label} from OTK (leaves the underlying resource untouched).`}
                        busy={!settings().connected || target().removing}
                        pendingLabel="Removing..."
                      >
                        Remove
                      </ActionButton>
                    </div>
                    <p class="otk-muted">{target().summaryLine}</p>
                    <div
                      role="group"
                      aria-label={`Grants for ${target().label}`}
                    >
                      <For
                        each={target().grants}
                        keyed={(grant) => grant.key}
                      >
                        {(grant) => (
                          <SettingsToggle
                            label={grant().label}
                            role="switch"
                            tooltip={`Grant ${target().label} to ${grant().label}.`}
                            checked={grant().checked}
                            unsettled={grant().pending}
                            disabled={!settings().connected || grant().pending}
                            onChange={(value) =>
                              props.onGrant(
                                grant().scope,
                                target().id,
                                value,
                              )}
                          />
                        )}
                      </For>
                    </div>
                  </article>
                )}
              </For>
            </section>
            <Show when={settings().forks.length > 0}>
              <section class="otk-sidecar-card" aria-label="Active forks">
                <header>
                  <h3>Active forks</h3>
                </header>
                <For
                  each={settings().forks}
                  keyed={(fork) => fork.id}
                >
                  {(fork) => (
                    <article
                      class="otk-sidecar-card"
                      data-target-fork={fork().id}
                      aria-label={fork().label}
                    >
                      <div class="otk-control-row">
                        <strong class="otk-control-label">
                          {fork().label}
                        </strong>
                        <span class="otk-control-label">
                          <code>{fork().id}</code>
                        </span>
                        <ActionButton
                          action={props.destroyForkAction(fork().id)}
                          tooltip={`Destroy ephemeral fork ${fork().label}.`}
                          busy={!settings().connected || fork().destroying}
                          pendingLabel="Destroying..."
                        >
                          Destroy
                        </ActionButton>
                      </div>
                      <p class="otk-muted">
                        {fork().summaryLine}
                        {" - "}
                        <Show
                          when={fork().ttlExpiresAt > now()}
                          fallback="Expired"
                        >
                          Expires in{" "}
                          <TimeText
                            time={remaining(
                              fork().ttlExpiresAt - now(),
                              "minute",
                            )}
                          />
                        </Show>
                      </p>
                    </article>
                  )}
                </For>
              </section>
            </Show>
            <section
              ref={(element) => {
                editorSection = element;
              }}
              class="otk-sidecar-card"
              aria-label={settings().draft.editingID
                ? "Edit target"
                : "Add target"}
            >
              <header>
                <h3>
                  {settings().draft.editingID
                    ? `Edit target: ${settings().draft.editingID}`
                    : "Add target"}
                </h3>
                <Show when={settings().draft.editingID}>
                  <ActionButton
                    action={props.cancelEditAction}
                    tooltip="Cancel editing and clear the target form."
                  >
                    Cancel edit
                  </ActionButton>
                </Show>
              </header>
              <Show
                when={settings().providerOptions.length > 0}
                fallback={
                  <p>No target providers are registered on this server.</p>
                }
              >
                <Form
                  title={settings().draft.editingID
                    ? "Update target"
                    : "Add target"}
                  submitLabel={settings().draft.editingID
                    ? "Save target"
                    : "Add target"}
                  tooltip="Save this compute target live without restarting OTK or containers."
                  pendingLabel="Saving target..."
                  pending={settings().saving}
                  editableWhilePending
                  submitDisabled={!settings().connected ||
                    !settings().activeProvider ||
                    (!settings().showFields && !settings().selectedPresetID)}
                  onSubmit={async () => {
                    const saved = await props.onSave();
                    if (!saved) {
                      const issues = Object.keys(settings().fieldIssues);
                      afterFocusLayout(() =>
                        revealTargetIssue(fieldElements, issues)
                      );
                    }
                  }}
                >
                  <label>
                    Provider<FormSelect
                      name="targetProvider"
                      label="Provider"
                      tooltip="Choose the compute target provider."
                      value={settings().draft.provider}
                      options={settings().providerOptions}
                      readonly={Boolean(settings().draft.editingID)}
                      onValue={props.onSelectProvider}
                    />
                  </label>
                  <Show
                    when={!settings().draft.editingID &&
                      (settings().discovering ||
                        settings().presetOptions.length > 0)}
                  >
                    <label>
                      Available target<FormSelect
                        name="targetPreset"
                        label="Available target"
                        value={settings().selectedPresetID}
                        options={settings().presetOptions}
                        pending={settings().discovering}
                        triggerText={settings().discovering
                          ? "Discovering available targets..."
                          : settings().selectedPresetID
                          ? undefined
                          : "Choose an available target"}
                        onValue={props.onSelectPreset}
                      />
                    </label>
                    <Show
                      when={!settings().showFields &&
                        settings().selectedPresetDetail}
                    >
                      {(detail) => <p class="otk-muted">{detail()}</p>}
                    </Show>
                  </Show>
                  <Show when={!settings().draft.editingID}>
                    <div class="otk-control-row">
                      <Show
                        when={!settings().showFields &&
                          (settings().discovering ||
                            settings().presetOptions.length > 0)}
                      >
                        <ActionButton
                          action={props.customizeAction}
                          tooltip="Show all manual target configuration fields."
                        >
                          Custom
                        </ActionButton>
                      </Show>
                      <ActionButton
                        action={props.refreshDiscoveryAction}
                        tooltip="Refresh available targets from this provider."
                        busy={!settings().connected || settings().discovering}
                        pendingLabel="Refreshing..."
                      >
                        Refresh
                      </ActionButton>
                    </div>
                  </Show>
                  <FeedbackStatus
                    error={!settings().draft.editingID &&
                        settings().discoveryFailed
                      ? "Could not discover available targets."
                      : undefined}
                  />
                  <Show when={settings().showFields}>
                    <label>
                      Target ID<FormInput
                        name="targetId"
                        value={settings().draft.id}
                        readonly={Boolean(settings().draft.editingID)}
                        onInput={(event) =>
                          props.onEditDraft({ id: event.currentTarget.value })}
                        spellcheck={false}
                        placeholder="build-target"
                        required
                      />
                    </label>
                    <label>
                      Label<FormInput
                        name="targetLabel"
                        value={settings().draft.label}
                        onInput={(event) =>
                          props.onEditDraft({
                            label: event.currentTarget.value,
                          })}
                        placeholder="Build target"
                        required
                      />
                    </label>
                    <Show when={settings().modeOptions.length > 1}>
                      <label>
                        Mode<FormSelect
                          name="targetMode"
                          label="Mode"
                          tooltip="Choose whether containers attach to a static target or fork ephemeral instances from a pool."
                          value={settings().draft.mode}
                          options={settings().modeOptions}
                          readonly={Boolean(settings().draft.editingID)}
                          onValue={(value) =>
                            props.onEditDraft({
                              mode: value === "pool" ? "pool" : "static",
                            })}
                        />
                      </label>
                    </Show>
                    <For each={settings().fields} keyed={(field) => field.key}>
                      {(field) => (
                        <div
                          data-target-field={field().key}
                          ref={(element) => {
                            const key = field().key;
                            fieldElements.set(key, element);
                            onCleanup(() => {
                              if (fieldElements.get(key) === element) {
                                fieldElements.delete(key);
                              }
                            });
                          }}
                        >
                          <span
                            class="otk-control-label"
                            title={field().title || field().key}
                          >
                            {field().title || field().key}
                          </span>
                          <Show when={field().description}>
                            {(description) => (
                              <p class="otk-muted">
                                {description()}
                              </p>
                            )}
                          </Show>
                          <FormField
                            field={field()}
                            draft={settings().draft.fieldDrafts[field().key] ??
                              {}}
                            value={settings().fieldValues[field().key]}
                            onText={(value) =>
                              props.onFieldText(field().key, value)}
                            onValue={(value) =>
                              props.onFieldValue(field().key, value)}
                            onChoice={(value) =>
                              props.onFieldChoice(field().key, value)}
                            onCustomText={(value) =>
                              props.onFieldCustomText(field().key, value)}
                            onAddCustom={() =>
                              props.onFieldAddCustom(field().key)}
                          />
                          <Show
                            when={settings().draft.attempted &&
                              settings().fieldIssues[field().key]}
                          >
                            {(issue) => <FeedbackStatus validation={issue()} />}
                          </Show>
                        </div>
                      )}
                    </For>
                    <Show when={settings().capabilityControls.length > 0}>
                      <div
                        role="group"
                        aria-label="Capabilities"
                      >
                        <For
                          each={settings().capabilityControls}
                          keyed={(capability) => capability.key}
                        >
                          {(capability) => (
                            <SettingsToggle
                              label={capability().label}
                              role="switch"
                              tooltip={capability().tooltip}
                              checked={capability().checked}
                              disabled={!settings().connected ||
                                settings().saving}
                              onChange={(value) =>
                                props.onSetCapability(capability().key, value)}
                            />
                          )}
                        </For>
                      </div>
                    </Show>
                  </Show>
                </Form>
              </Show>
            </section>
          </>
        )}
      </Show>
    </section>
  );
}
