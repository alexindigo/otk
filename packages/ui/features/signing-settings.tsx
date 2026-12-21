// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ActionControl,
  Signing,
  SigningPickerIntent,
  SigningPickerView,
} from "@otk/client";
import ActionButton from "../components/ActionButton.tsx";
import ButtonFace from "../components/ButtonFace.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import SigningPicker from "../components/SigningPicker.tsx";
import Form, { FormInput, FormSelect } from "../components/Form.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";

interface SshHostActions {
  onEditSshHost: Signing["editSshHost"];
  onEditSshHostField: Signing["editSshHostField"];
  onCancelSshHostEdit: Signing["cancelSshHostEdit"];
  onSaveSshHost: Signing["saveSshHost"];
  removeSshHostAction(alias: string): ActionControl;
}

type SettingsView = NonNullable<Signing["settings"]>;

export default function SigningSettings(
  props: {
    settings: Signing["settings"];
    address: string;
    adding: boolean;
    loading: boolean;
    failed: boolean;
    picker?: SigningPickerView;
    onAddress(value: string): void;
    onAdd(): Promise<void>;
    removeAction(id: string): ActionControl;
    onAccept(value: boolean): void;
    onVolunteer(sourceID: string, fingerprint: string, value: boolean): void;
    onPick(value: SigningPickerIntent): void;
    retryAction: ActionControl;
  } & SshHostActions,
) {
  return (
    <section class="otk-project-settings" aria-label="Signing">
      <header>
        <h2>Signing</h2>
        <p>Keys this OTK and connected OTKs share for signing git commits.</p>
      </header>
      <div hidden={!props.loading}>
        <FeedbackStatus
          feedback={props.loading
            ? { kind: "pending", text: "Checking local signing keys..." }
            : undefined}
        />
      </div>
      <Show when={props.failed}>
        <p role="alert">Couldn't check signing keys.</p>
        <ActionButton action={props.retryAction}>Retry</ActionButton>
      </Show>
      <Show when={props.settings}>
        {(settings) => (
          <>
            <section class="otk-sidecar-card" aria-label="This OTK">
              <header>
                <h3>This OTK</h3>
                <span class="otk-control-label">{settings().label}</span>
              </header>
              <Show
                when={!settings().sources.length && !props.loading &&
                  !props.failed}
              >
                <p>No local agent sources found.</p>
              </Show>
              <For each={settings().sources} keyed={(source) => source.id}>
                {(source) => (
                  <section aria-label={source().label}>
                    <p class="otk-control-label" title={source().path}>
                      {source().label}: {source().status}
                    </p>
                    <Show
                      when={!source().keys.length &&
                        source().status === "online"}
                    >
                      <p>No keys in this agent.</p>
                    </Show>
                    <For each={source().keys} keyed={(key) => key.fingerprint}>
                      {(key) => (
                        <div
                          class="otk-control-row"
                          role="group"
                          aria-label={key().label}
                        >
                          <span
                            class="otk-control-label"
                            title={key().fingerprint}
                          >
                            {key().label}
                          </span>
                          <SettingsToggle
                            label="Volunteer"
                            role="switch"
                            tooltip={`Volunteer ${key().label} - share this key in the pool.`}
                            checked={key().checked}
                            disabled={!settings().connected || key().pending}
                            onChange={(value) =>
                              props.onVolunteer(
                                source().id,
                                key().fingerprint,
                                value,
                              )}
                          />
                        </div>
                      )}
                    </For>
                  </section>
                )}
              </For>
            </section>
            <section class="otk-sidecar-card" aria-label="Connected OTKs">
              <header>
                <h3>Connected OTKs</h3>
              </header>
              <SettingsToggle
                label="Accept peer connections"
                role="switch"
                tooltip="Accept peer connections - allow other OTKs to connect to this one."
                checked={settings().accept.checked}
                disabled={!settings().connected || settings().accept.pending}
                onChange={props.onAccept}
              />
              <p>Trusted LAN only. Peer connections have no authentication.</p>
              <Show when={!settings().peers.length}>
                <p>No connected OTKs.</p>
              </Show>
              <For each={settings().peers} keyed={(peer) => peer.id}>
                {(peer) => (
                  <div
                    class="otk-control-row"
                    role="group"
                    aria-label={peer().label}
                  >
                    <strong class="otk-control-label" title={peer().label}>
                      {peer().label}
                    </strong>
                    <span
                      class="otk-control-label"
                      title={peer().address ?? undefined}
                    >
                      {peer().address}
                    </span>
                    <span>{peer().online ? "Connected" : "Offline"}</span>
                    <ActionButton
                      action={props.removeAction(peer().id)}
                      tooltip={`Remove ${peer().label} from the peer list.`}
                      busy={!settings().connected || peer().pending}
                      pendingLabel="Removing..."
                    >
                      Remove
                    </ActionButton>
                  </div>
                )}
              </For>
              <Form
                title="Add OTK"
                submitLabel="Add OTK"
                pendingLabel="Adding OTK..."
                pending={props.adding}
                editableWhilePending
                submitDisabled={!settings().connected}
                onSubmit={props.onAdd}
              >
                <label>
                  OTK host:port<FormInput
                    name="peerAddress"
                    value={props.address}
                    onInput={(event) =>
                      props.onAddress(event.currentTarget.value)}
                    spellcheck={false}
                    placeholder="computer:4310"
                    required
                  />
                </label>
              </Form>
            </section>
            <section class="otk-sidecar-card" aria-label="Key pool">
              <header>
                <h3>Key pool</h3>
              </header>
              <Show when={!settings().pool.length}>
                <p>No volunteered keys.</p>
              </Show>
              <For each={settings().pool} keyed={(key) => key.id}>
                {(key) => (
                  <div
                    class="otk-control-row"
                    role="group"
                    aria-label={key().label}
                  >
                    <strong class="otk-control-label" title={key().fingerprint}>
                      {key().label}
                    </strong>
                    <span class="otk-control-label" title={key().holder}>
                      {key().holder}
                    </span>
                    <span>{key().online ? "Online" : "Offline"}</span>
                  </div>
                )}
              </For>
            </section>
            <Show when={props.picker}>
              {(picker) => (
                <section class="otk-sidecar-card" aria-label="Default key">
                  <SigningPicker
                    label="Default key"
                    caption={<h3 class="otk-control-label">Default key</h3>}
                    view={picker()}
                    onPick={props.onPick}
                  />
                </section>
              )}
            </Show>
            <Show when={settings().sshHostForm}>
              {(form) => (
                <SshHostAliases
                  form={form()}
                  hosts={settings().sshHosts}
                  connected={settings().connected}
                  onEditSshHost={props.onEditSshHost}
                  onEditSshHostField={props.onEditSshHostField}
                  onCancelSshHostEdit={props.onCancelSshHostEdit}
                  onSaveSshHost={props.onSaveSshHost}
                  removeSshHostAction={props.removeSshHostAction}
                />
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}

function SshHostAliases(
  props: {
    form: NonNullable<SettingsView["sshHostForm"]>;
    hosts: SettingsView["sshHosts"];
    connected: boolean;
  } & SshHostActions,
) {
  return (
    <section class="otk-sidecar-card" aria-label="SSH host aliases">
      <header>
        <h3>SSH host aliases</h3>
      </header>
      <p>
        Map host names or aliases to a volunteered key for git push and clone
        inside containers.
      </p>
      <Show when={!props.hosts.length}>
        <p>No SSH host aliases configured.</p>
      </Show>
      <For each={props.hosts} keyed={(host) => host.alias}>
        {(host) => (
          <div class="otk-control-row" role="group" aria-label={host().alias}>
            <strong class="otk-control-label" title={host().alias}>
              {host().alias}
            </strong>
            <span class="otk-control-label" title={host().destination}>
              {host().destination}
            </span>
            <span class="otk-control-label" title={host().fingerprint}>
              {host().keyLabel}
            </span>
            <span>{host().online ? "Online" : "Offline"}</span>
            <ButtonFace
              type="button"
              disabled={!props.connected || host().pending ||
                props.form.pending || !!props.form.editing}
              onClick={() =>
                props.onEditSshHost(host().alias)}
              help={`Edit ${host().alias}.`}
            >
              Edit
            </ButtonFace>
            <ActionButton
              action={props.removeSshHostAction(host().alias)}
              tooltip={`Remove ${host().alias} from SSH host aliases.`}
              busy={host().removing}
              pendingLabel="Removing..."
            >
              Remove
            </ActionButton>
          </div>
        )}
      </For>
      <Form
        title={props.form.editing
          ? "Edit SSH host alias"
          : "Add SSH host alias"}
        submitLabel={props.form.editing ? "Save alias" : "Add alias"}
        pendingLabel="Saving SSH host alias..."
        pending={props.form.pending}
        submitDisabled={!props.form.canSave}
        onSubmit={props.onSaveSshHost}
      >
        <label>
          Alias<FormInput
            name="alias"
            value={props.form.draft.alias}
            onInput={(event) =>
              props.onEditSshHostField("alias", event.currentTarget.value)}
            readonly={!!props.form.editing}
            spellcheck={false}
            placeholder="aur-atmosphera"
            maxlength={128}
            required
          />
        </label>
        <Show when={props.form.duplicate}>
          <p>This alias already exists. Use Edit to change it.</p>
        </Show>
        <label>
          Hostname<FormInput
            name="hostname"
            value={props.form.draft.hostname}
            onInput={(event) =>
              props.onEditSshHostField("hostname", event.currentTarget.value)}
            spellcheck={false}
            placeholder="aur.archlinux.org"
            maxlength={253}
            required
          />
        </label>
        <label>
          User<FormInput
            name="user"
            value={props.form.draft.user}
            onInput={(event) =>
              props.onEditSshHostField("user", event.currentTarget.value)}
            spellcheck={false}
            placeholder="aur"
            maxlength={64}
            required
          />
        </label>
        <label>
          Port<FormInput
            name="port"
            type="number"
            value={props.form.draft.port}
            onInput={(event) =>
              props.onEditSshHostField("port", event.currentTarget.value)}
            min={1}
            max={65535}
            placeholder="22"
            required
          />
        </label>
        <label>
          Key<FormSelect
            name="fingerprint"
            label="Key"
            value={props.form.draft.fingerprint}
            triggerText={props.form.keyLabel}
            options={props.form.options}
            readonly={!props.connected || !props.form.options.length}
            onValue={(value) => props.onEditSshHostField("fingerprint", value)}
          />
        </label>
        <Show when={props.form.editing}>
          <div class="otk-control-row">
            <ButtonFace
              type="button"
              disabled={props.form.pending}
              onClick={props.onCancelSshHostEdit}
              help="Discard edits to this SSH host alias."
            >
              Cancel
            </ButtonFace>
          </div>
        </Show>
      </Form>
    </section>
  );
}
