// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ActionControl,
  TargetFormDraft,
  TargetSettingsView,
} from "@otk/client";
import type { TargetScope } from "@otk/protocol";
import ActionButton from "../components/ActionButton.tsx";
import Form, { FormInput, FormSelect } from "../components/Form.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";

const URI_OPTIONS = [
  {
    value: "qemu:///session",
    label: "User session (qemu:///session)",
  },
  {
    value: "qemu:///system",
    label: "System libvirt (qemu:///system)",
  },
] as const;

export default function TargetSettings(props: {
  settings: TargetSettingsView | undefined;
  onEditDraft(patch: Partial<TargetFormDraft>): void;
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
          Local libvirt VMs exposed live to containers over{" "}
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
              <For each={settings().targets} keyed={(target) => target.id}>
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
                        tooltip={`Remove ${target().label} from OTK (leaves the VM untouched).`}
                        busy={!settings().connected || target().removing}
                        pendingLabel="Removing..."
                      >
                        Remove
                      </ActionButton>
                    </div>
                    <p class="otk-muted">
                      {target().uri} · domain <code>{target().domain}</code> ·
                      {" "}
                      <code>{target().sshUser}</code>@
                      <code>{target().host ?? "auto"}</code> ·{" "}
                      <code>{target().workspace}</code> ·{" "}
                      {target().capabilitiesLabel}
                    </p>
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
                submitDisabled={!settings().connected}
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
                    placeholder="iput"
                    required
                  />
                </label>
                <label>
                  Label<FormInput
                    name="targetLabel"
                    value={settings().draft.label}
                    onInput={(event) =>
                      props.onEditDraft({ label: event.currentTarget.value })}
                    placeholder="iput VM"
                    required
                  />
                </label>
                <label>
                  Libvirt URI<FormSelect
                    name="targetUri"
                    label="Libvirt URI"
                    tooltip="Choose user-session or system libvirt connection."
                    value={settings().draft.uri}
                    options={URI_OPTIONS}
                    onValue={(value) =>
                      props.onEditDraft({
                        uri: value === "qemu:///system"
                          ? "qemu:///system"
                          : "qemu:///session",
                      })}
                  />
                </label>
                <label>
                  VM domain<FormInput
                    name="targetDomain"
                    value={settings().draft.domain}
                    onInput={(event) =>
                      props.onEditDraft({ domain: event.currentTarget.value })}
                    spellcheck={false}
                    placeholder="arch-iput"
                    required
                  />
                </label>
                <label>
                  SSH user<FormInput
                    name="targetSshUser"
                    value={settings().draft.sshUser}
                    onInput={(event) =>
                      props.onEditDraft({ sshUser: event.currentTarget.value })}
                    spellcheck={false}
                    placeholder="tester"
                    required
                  />
                </label>
                <label>
                  Guest workspace<FormInput
                    name="targetWorkspace"
                    value={settings().draft.workspace}
                    onInput={(e) =>
                      props.onEditDraft({ workspace: e.currentTarget.value })}
                    spellcheck={false}
                    placeholder="/home/tester/work"
                    required
                  />
                </label>
                <label>
                  SSH host (optional)<FormInput
                    name="targetHost"
                    value={settings().draft.host}
                    onInput={(event) =>
                      props.onEditDraft({ host: event.currentTarget.value })}
                    spellcheck={false}
                    placeholder="auto from virsh domifaddr"
                  />
                </label>
                <label>
                  SSH key path (optional)<FormInput
                    name="targetSshKeyPath"
                    value={settings().draft.sshKeyPath}
                    onInput={(e) =>
                      props.onEditDraft({ sshKeyPath: e.currentTarget.value })}
                    spellcheck={false}
                    placeholder="/home/user/.ssh/id_ed25519"
                  />
                </label>
                <SettingsToggle
                  label="Allow start"
                  role="switch"
                  tooltip="Allow granted containers to start this VM."
                  checked={settings().draft.allowStart}
                  disabled={!settings().connected || settings().saving}
                  onChange={(value) => props.onEditDraft({ allowStart: value })}
                />
                <SettingsToggle
                  label="Allow stop"
                  role="switch"
                  tooltip="Allow granted containers to stop this VM."
                  checked={settings().draft.allowStop}
                  disabled={!settings().connected || settings().saving}
                  onChange={(value) => props.onEditDraft({ allowStop: value })}
                />
                <SettingsToggle
                  label="Allow snapshots"
                  role="switch"
                  tooltip="Allow granted containers to list, create, revert, and delete VM snapshots."
                  checked={settings().draft.allowSnapshots}
                  disabled={!settings().connected || settings().saving}
                  onChange={(value) =>
                    props.onEditDraft({ allowSnapshots: value })}
                />
              </Form>
            </section>
          </>
        )}
      </Show>
    </section>
  );
}
