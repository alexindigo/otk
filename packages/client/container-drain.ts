// SPDX-License-Identifier: LGPL-3.0-only
import type { ContainerDrainSummary, ExecutionProfile } from "@otk/protocol";

export function hasLiveDrain(drain?: ContainerDrainSummary): boolean {
  return drain?.state === "starting" || drain?.state === "active";
}

export function isDrainMissingModels(drain?: ContainerDrainSummary): boolean {
  return drain?.state === "active" &&
    drain.blocked > 0 &&
    (drain.missingModels?.length ?? 0) > 0;
}

export function canUpgradeAndDrain(
  profile: ExecutionProfile,
  isCurrent: boolean,
): boolean {
  return isCurrent &&
    !profile.staged &&
    !!profile.instance &&
    profile.controls &&
    profile.status === "running" &&
    (profile.templateChanged?.length ?? 0) > 0 &&
    !hasLiveDrain(profile.drain);
}

export function canResumeDrain(
  profile: ExecutionProfile,
  hasCurrentTarget: boolean,
): boolean {
  return hasCurrentTarget &&
    !profile.staged &&
    profile.scopes.length === 0 &&
    !!profile.instance &&
    profile.controls &&
    profile.sessions > 0 &&
    !hasLiveDrain(profile.drain);
}

export function drainCancelInstance(
  instance: string | undefined,
  drain: ContainerDrainSummary,
): string | undefined {
  return drain.role === "source" ? instance : (drain.peerInstance || instance);
}

export function drainTargetInstance(
  instance: string | undefined,
  drain: ContainerDrainSummary,
): string | undefined {
  return drain.role === "target" ? instance : (drain.peerInstance || undefined);
}

export function drainCountsText(drain: ContainerDrainSummary): string {
  return `${drain.moved} moved, ${drain.busy} busy, ${drain.blocked} held back`;
}

export function drainRowText(
  drain: ContainerDrainSummary,
): string | undefined {
  if (drain.state === "starting") return "Starting upgrade...";
  if (drain.state === "active") {
    return drain.role === "source"
      ? `Draining: ${drainCountsText(drain)}`
      : `Receiving drained sessions (${drain.moved} moved)`;
  }
  if (drain.state === "failed") {
    return drain.error ? `Upgrade failed: ${drain.error}` : "Upgrade failed";
  }
  return undefined;
}

export function drainBlockedHint(
  drain?: ContainerDrainSummary,
): string | undefined {
  if (!drain) return undefined;
  if (drain.state === "active" && drain.missingModels?.length) {
    const models = drain.missingModels.join(", ");
    return drain.role === "target"
      ? `Missing: ${models} -- sign in here`
      : `Held back: waiting on new container for ${models}`;
  }
  if (drain.state === "active" && drain.blocked > 0 && drain.blockedReason) {
    return drain.blockedReason;
  }
  return undefined;
}

export function hasDrainDetails(drain?: ContainerDrainSummary): boolean {
  if (!drain) return false;
  return isDrainMissingModels(drain) ||
    (drain.state === "active" &&
      (drain.blocked > 0 || !!drain.blockedReason || !!drain.warning)) ||
    (drain.state === "failed" && !!drain.error);
}
