// SPDX-License-Identifier: LGPL-3.0-only
/** Where an unsent session would run, and what that place offers its composer. */
import type { HarnessInstance } from "@otk/protocol";
import type { SlottedModelCatalog } from "./model-groups.ts";
import type { DraftOfferCapabilities } from "./prompt-selection.ts";
import type { ServerResources } from "./server-resources.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import { placeDraftInstances } from "./task-navigation.ts";

/** `stoppedSlots` are offered only while the place has no running instance. */
export interface DraftPlace {
  readonly connected: readonly HarnessInstance[];
  readonly stoppedSlots: readonly { slot: string; label: string }[];
}

export function instanceSlot(instance: HarnessInstance): string {
  return instance.adapterKind ?? instance.kind;
}

/** Resolve all candidate instances for a draft's live execution place. */
export function resolveDraftPlaceInstances(
  resources: Pick<
    ServerResources,
    "server" | "projectExecutionTarget" | "programs" | "adapterSettings"
  >,
  waiting: { readonly target: ProjectSelection },
): DraftPlace {
  const { sidecarId } = waiting.target;
  const server = resources.server(sidecarId);
  const roster = server?.roster?.instances ?? [];
  const execution = resources.projectExecutionTarget(waiting.target);
  const profile = resources.programs(sidecarId).profile(
    execution?.targetProfile,
  );
  if (execution?.desired.mode === "container") {
    if (profile?.status === "running") {
      return {
        connected: placeDraftInstances(profile.instance, roster),
        stoppedSlots: [],
      };
    }
    const known = profile?.instance
      ? roster.filter((item) =>
        (item.place ?? item.profileID ?? item.id) === profile.instance
      )
      : [];
    if (known.length) {
      return {
        connected: [],
        stoppedSlots: known.map((item) => ({
          slot: instanceSlot(item),
          label: item.displayName ?? item.label,
        })),
      };
    }
    const enabled = (resources.adapterSettings(sidecarId) ?? [])
      .filter((item) => item.applied)
      .map((item) => ({ slot: item.kind, label: item.label }));
    return { connected: [], stoppedSlots: enabled };
  }
  const hostInstances = roster.filter((item) =>
    item.status === "connected" && !item.container && !item.profileID &&
    !item.place
  );
  return { connected: hostInstances, stoppedSlots: [] };
}

/** The chosen slot while the place offers it, otherwise the place's first. */
export function draftSlot(
  place: DraftPlace,
  chosen: string | undefined,
): string | undefined {
  if (
    chosen &&
    (place.connected.some((item) => instanceSlot(item) === chosen) ||
      place.stoppedSlots.some(({ slot }) => slot === chosen))
  ) return chosen;
  return place.connected[0]
    ? instanceSlot(place.connected[0])
    : place.stoppedSlots[0]?.slot;
}

/** The running instance behind a slot; a stopped place has none. */
export function draftInstance(
  place: DraftPlace | undefined,
  slot: string | undefined,
): HarnessInstance | undefined {
  if (!place || !slot) return undefined;
  return place.connected.find((item) => instanceSlot(item) === slot);
}

export function draftCapabilities(
  instance: HarnessInstance | undefined,
): DraftOfferCapabilities {
  if (!instance) {
    // Stopped container or single-host default: allow standard capabilities
    // until container starts; server validates slot capabilities at Send.
    return { files: true, images: true, pdf: true, shell: true };
  }
  const caps = instance.capabilities;
  return {
    files: caps.includes("files"),
    images: caps.includes("images") || caps.includes("prompt"),
    pdf: caps.includes("files"),
    shell: caps.includes("shell"),
  };
}

/** One model source per slot; `catalog` is asked only for running instances. */
export function draftSlottedModels(
  place: DraftPlace,
  catalog: (instanceID: string) => SlottedModelCatalog["catalog"],
): readonly SlottedModelCatalog[] {
  if (place.connected.length) {
    return place.connected.map((item) => ({
      slot: instanceSlot(item),
      label: item.displayName ?? item.label,
      catalog: catalog(item.id),
      connected: true,
    }));
  }
  return place.stoppedSlots.map(({ slot, label }) => ({
    slot,
    label,
    connected: false,
  }));
}

/** Lookups are read only when the decision needs them, so a reactive caller
 * depends on no more than it used. */
export interface DraftFrecencyFacts {
  /** The live session already has its own frecency catalog. */
  liveCatalog: boolean;
  draft(): ProjectSelection | undefined;
  live(): boolean;
}

/** Returns `previous` itself while the project is the same. A session that just
 * went live keeps the draft's project until its own catalog is there. */
export function nextDraftFrecencyTarget(
  previous: ProjectSelection | undefined,
  facts: DraftFrecencyFacts,
): ProjectSelection | undefined {
  if (facts.liveCatalog) return undefined;
  const target = facts.draft();
  if (!target) return facts.live() ? previous : undefined;
  const { sidecarId, directory } = target;
  return previous?.sidecarId === sidecarId && previous.directory === directory
    ? previous
    : { sidecarId, directory };
}
