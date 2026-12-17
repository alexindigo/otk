// SPDX-License-Identifier: LGPL-3.0-only
import { Show } from "solid-js";
import { type Signing, signingDefaultScope } from "@otk/client";
import type { SigningScope } from "@otk/protocol";
import SigningPicker from "../components/SigningPicker.tsx";
import SigningSettings from "../features/signing-settings.tsx";
import { retainForReload } from "../state/reload.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";

type Failure = (cause: unknown) => void;

export function SigningSettingsPort(props: { owner: Signing; fail: Failure }) {
  const owner = props.owner;
  const { commands } = useCommandPorts();
  const retry = ownedAction("Retry signing discovery", owner.refresh);
  const remove = ownedAction("Remove signing peer", owner.remove, {
    arguments: { type: "string" },
  });
  const removeSshHost = ownedAction(
    "Remove SSH host alias",
    owner.removeSshHost,
    {
      arguments: { type: "string" },
      availability(_context, alias) {
        const settings = owner.settings;
        if (!settings?.connected) {
          return { available: false, reason: "OTK is disconnected." };
        }
        if (settings.sshHostForm?.editing === alias) {
          return {
            available: false,
            reason: "Finish or cancel editing first.",
          };
        }
        return { available: true };
      },
    },
  );
  retainForReload("signing:ssh-host-alias", owner.sshHostReload);
  retainForReload("signing:peer-address", {
    snapshot: () => owner.address,
    restore: function restore(value) {
      if (typeof value === "string") owner.editAddress(value);
    },
  });
  return (
    <SigningSettings
      settings={owner.settings}
      address={owner.address}
      adding={owner.adding}
      loading={owner.loading}
      failed={owner.failed}
      picker={owner.picker(signingDefaultScope)}
      onAddress={owner.editAddress}
      onAdd={owner.add}
      removeAction={(id) =>
        commands.control(remove.commandId, id, {
          target: {
            label: owner.settings?.peers.find((peer) => peer.id === id)?.label,
          },
          unshown: "The signing peer was not removed.",
          recovery: "Check the peer list and try again.",
        })}
      onAccept={(value) => void owner.accept(value).catch(props.fail)}
      onVolunteer={(id, fingerprint, value) =>
        void owner.volunteer(id, fingerprint, value).catch(props.fail)}
      onPick={(value) =>
        void owner.set(signingDefaultScope, value)?.catch(props.fail)}
      onEditSshHost={owner.editSshHost}
      onEditSshHostField={owner.editSshHostField}
      onCancelSshHostEdit={owner.cancelSshHostEdit}
      onSaveSshHost={owner.saveSshHost}
      removeSshHostAction={(alias) =>
        commands.control(removeSshHost.commandId, alias, {
          target: { label: alias },
          unshown: "The SSH host alias was not removed.",
          recovery: "Check the SSH host aliases and try again.",
        })}
      retryAction={commands.control(retry.commandId, undefined, {
        target: { label: owner.settings?.label },
        unshown: "Signing keys were not checked.",
        recovery: "Check the OTK connection and try again.",
      })}
    />
  );
}

export function ProgramSigningPort(
  props: { owner: Signing; programID: string; fail: Failure },
) {
  const scope = (): SigningScope => ({ kind: "program", id: props.programID });
  return (
    <Show when={props.owner.picker(scope())}>
      {(picker) => (
        <div class="otk-control-grow">
          <SigningPicker
            label="Signing key"
            inline
            view={picker()}
            onPick={(value) =>
              void props.owner.set(scope(), value)?.catch(props.fail)}
          />
        </div>
      )}
    </Show>
  );
}
