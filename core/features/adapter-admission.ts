// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterSet,
  type IndexMetadata,
  instanceLabel,
  OperationFailure,
} from "@otk/protocol";
import type { InstanceRegistry, InstanceRuntime } from "../instances.ts";

export interface AdapterAdmissionDeps {
  sessions(): Iterable<IndexMetadata>;
  pendingApproval?(instance: string): boolean;
  pendingForm?(instance: string): boolean;
  draining?(instance: string): boolean;
  unseen?(session: string): boolean;
  retainedUnseen?(instance: string): boolean;
}

export type InstanceIdleClassification =
  | { state: "idle" }
  | { state: "busy"; reason: string }
  | { state: "unproven"; id: string; label: string };

export function adapterDetachOwners(
  instances: InstanceRegistry,
  change: AdapterSet,
  nextHostKind: string,
): InstanceRuntime[] {
  const host = instances.default;
  return [...instances.values()].filter((owner) => {
    const descriptor = owner.descriptor;
    return !change.enabled &&
        (descriptor.adapterKind ?? descriptor.kind) === change.kind ||
      owner === host && descriptor.kind !== "none" &&
        descriptor.kind !== nextHostKind;
  });
}

/** Only a positive idle observation admits detach without confirmation. */
export function classifyInstanceIdle(
  owner: InstanceRuntime,
  deps: AdapterAdmissionDeps,
): InstanceIdleClassification {
  const { id, kind } = owner.descriptor;
  const label = owner.descriptor.label ?? instanceLabel({
    ...owner.descriptor,
    container: owner.container,
  });
  const status = owner.container?.status;
  if (
    owner.hasActiveEffect() || status === "starting" || status === "stopping" ||
    status === "restarting" || deps.draining?.(id)
  ) {
    return { state: "busy", reason: `${label} has active work.` };
  }
  if (deps.pendingApproval?.(id) || deps.pendingForm?.(id)) {
    return { state: "busy", reason: `${label} needs a response.` };
  }
  const unseen = {
    state: "busy",
    reason: `${label} has an unseen finished session. View it first.`,
  } as const;
  if (deps.retainedUnseen?.(id)) return unseen;
  let current = owner.connectionState === "connected";
  for (const session of deps.sessions()) {
    if (session.owner !== id || session.deleted) continue;
    if (deps.unseen?.(session.id)) return unseen;
    if (
      session.attention.permissions || session.attention.questions ||
      session.activity?.permissions?.fresh &&
        session.activity.permissions.keys.length ||
      session.activity?.inputs?.fresh && session.activity.inputs.keys.length
    ) {
      return { state: "busy", reason: `${label} needs a response.` };
    }
    if (session.activityAuthority !== "current") current = false;
    else if (
      session.status === "busy" || session.status === "retry" ||
      session.activity?.work?.fresh && session.activity.work.keys.length ||
      session.activity?.completion?.continuation?.length
    ) {
      return { state: "busy", reason: `${label} has active work.` };
    }
  }
  return kind === "none" || current
    ? { state: "idle" }
    : { state: "unproven", id, label };
}

export function evaluateAdapterDisable(
  owners: readonly InstanceRuntime[],
  deps: AdapterAdmissionDeps,
  force: boolean,
): void {
  const unproven: { id: string; label: string }[] = [];
  for (const owner of owners) {
    const verdict = classifyInstanceIdle(owner, deps);
    if (verdict.state === "busy") {
      throw new OperationFailure("rejected", "adapter.busy", undefined, {
        reason: verdict.reason,
      });
    }
    if (verdict.state === "unproven") {
      unproven.push({ id: verdict.id, label: verdict.label });
    }
  }
  if (!force && unproven.length) {
    throw new OperationFailure("rejected", "adapter.unproven", undefined, {
      reason: `Can't confirm ${
        unproven.map(({ label }) => label).join(", ")
      } is idle.`,
      details: JSON.stringify({ unproven }),
    });
  }
}
