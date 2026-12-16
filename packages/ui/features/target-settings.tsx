// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ActionControl,
  TargetCapabilityKey,
  TargetFormDraft,
  TargetSettingsView,
} from "@otk/client";
import type { FormValue, TargetScope } from "@otk/protocol";
import ActionButton from "../components/ActionButton.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";
import Form, { FormInput, FormSelect } from "../components/Form.tsx";
import FormField from "../components/FormField.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";

export default function TargetSettings(props: {
  settings: TargetSettingsView | undefined;
  onEditDraft(
    patch: Partial<Pick<TargetFormDraft, "id" | "label" | "mode">>,
  ): void;
  onSelectProvider(kind: string): void;
  onFieldText(key: string, text: string): void;
  onFieldValue(key: string, value?: FormValue): void;
  onFieldChoice(key: string, value: string): void;
  onFieldCustomText(key: string, text: string): void;
  onFieldAddCustom(key: string): void;
  onSetCapability(key: TargetCapabilityKey, value: boolean): void;
  editAction(id: string): ActionControl;
  cancelEditAction: ActionControl;
  onSave(): Promise<void>;
  removeAction(id: string): ActionControl;
  onGrant(scope: TargetScope, targetID: string, granted: boolean): void;
}) {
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
            <section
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
                    !settings().activeProvider}
                  onSubmit={async () => {
                    await props.onSave();
                  }}
                >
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
                        props.onEditDraft({ label: event.currentTarget.value })}
                      placeholder="Build target"
                      required
                    />
                  </label>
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
                      <div>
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
                </Form>
              </Show>
            </section>
          </>
        )}
      </Show>
    </section>
  );
}
