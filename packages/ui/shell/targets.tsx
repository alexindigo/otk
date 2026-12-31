// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect } from "solid-js";
import type { Targets } from "@otk/client";
import TargetSettings from "../features/target-settings.tsx";
import { ownedAction, useCommandPorts } from "../keyboard/context.tsx";

type Failure = (cause: unknown) => void;

export function TargetSettingsPort(props: { owner: Targets; fail: Failure }) {
  const owner = props.owner;
  const { commands } = useCommandPorts();
  createEffect(() => props.owner, (current) => current.refreshDiscovery());
  const edit = ownedAction("Edit compute target", owner.startEdit, {
    arguments: { type: "string" },
  });
  const cancelEdit = ownedAction(
    "Cancel compute target edit",
    owner.cancelEdit,
  );
  const customize = ownedAction(
    "Customize compute target",
    owner.customize,
  );
  const refreshDiscovery = ownedAction(
    "Refresh available targets",
    owner.refreshDiscovery,
  );
  const remove = ownedAction("Remove compute target", owner.remove, {
    arguments: { type: "string" },
  });
  const destroyFork = ownedAction(
    "Destroy compute target fork",
    owner.destroyFork,
    {
      arguments: { type: "string" },
    },
  );
  return (
    <TargetSettings
      settings={owner.settings}
      onEditDraft={owner.editDraft}
      onSelectProvider={owner.selectProvider}
      onSelectPreset={owner.selectPreset}
      onFieldText={owner.setFieldText}
      onFieldValue={owner.setFieldValue}
      onFieldChoice={owner.pickFieldChoice}
      onFieldCustomText={owner.setFieldCustomText}
      onFieldAddCustom={owner.addFieldCustom}
      onSetCapability={owner.setCapability}
      editAction={(id) =>
        commands.control(edit.commandId, id, {
          target: {
            label: owner.settings?.targets.find((item) => item.id === id)
              ?.label,
          },
          shown: () => owner.settings?.draft.editingID === id,
          unshown: "Could not open target editor.",
          recovery: "Select the target and try again.",
        })}
      cancelEditAction={commands.control(cancelEdit.commandId, undefined, {
        target: { label: owner.settings?.draft.editingID ?? "target" },
        shown: () => owner.settings?.draft.editingID === undefined,
        unshown: "Could not cancel editing.",
        recovery: "Try again.",
      })}
      customizeAction={commands.control(customize.commandId, undefined, {
        target: { label: owner.settings?.draft.label || "target" },
        shown: () => owner.settings?.draft.custom === true,
        unshown: "Could not show manual target fields.",
        recovery: "Try again.",
      })}
      refreshDiscoveryAction={commands.control(
        refreshDiscovery.commandId,
        undefined,
        {
          target: {
            label: owner.settings?.activeProvider?.label || "targets",
          },
          unshown: "Could not refresh available targets.",
          recovery: "Check the OTK connection and try again.",
        },
      )}
      onSave={() => owner.save()}
      removeAction={(id) =>
        commands.control(remove.commandId, id, {
          target: {
            label: owner.settings?.targets.find((item) => item.id === id)
              ?.label,
          },
          shown: () => !owner.settings?.targets.some((item) => item.id === id),
          unshown: "The compute target was not removed.",
          recovery: "Check the targets list and try again.",
        })}
      destroyForkAction={(id) =>
        commands.control(destroyFork.commandId, id, {
          target: {
            label: owner.settings?.forks.find((item) => item.id === id)
              ?.label,
          },
          shown: () => !owner.settings?.forks.some((item) => item.id === id),
          unshown: "The target fork was not destroyed.",
          recovery: "Check the active forks list and try again.",
        })}
      onGrant={(scope, targetID, granted) =>
        void owner.setGrant(scope, targetID, granted).catch(props.fail)}
    />
  );
}
