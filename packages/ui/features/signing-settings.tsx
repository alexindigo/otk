// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import type {
  ActionControl,
  Signing,
  SigningPickerIntent,
  SigningPickerView,
} from "@otk/client";
import ActionButton from "../components/ActionButton.tsx";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import SigningPicker from "../components/SigningPicker.tsx";
import Form, { FormInput } from "../components/Form.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";

export default function SigningSettings(props: {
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
}) {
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
          </>
        )}
      </Show>
    </section>
  );
}
