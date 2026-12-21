// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ExecutionProfile,
  type ExecutionSetting,
  type HarnessInstance,
  type HarnessRoster,
  knownHarnessState,
  type ServerFrame,
  welcomeCapabilities,
} from "@otk/protocol";

type Welcome = Extract<ServerFrame, { t: "welcome" }>;
type Status = Extract<ServerFrame, { t: "harness" }>;

export function instance(roster: HarnessRoster | undefined, id?: string) {
  return roster?.instances.find((value) => value.id === (id ?? roster.default));
}

export function providerInstanceForPlace(
  roster: readonly HarnessInstance[] | undefined,
  place: string,
): HarnessInstance | undefined {
  return roster?.find((row) =>
    (row.place === place || (place === "host" && row.id === "host")) &&
    row.status === "connected" && row.capabilities.includes("providers")
  );
}

export function executionAccountPlace(
  desired: ExecutionSetting | undefined,
  profile: ExecutionProfile | undefined,
): string | undefined {
  if (desired?.mode === "host") return "host";
  if (profile?.status === "running") return profile.instance;
}

export function acceptHarnesses(frame: Welcome): HarnessRoster {
  if (frame.roster) return normalizeRoster(frame.roster);
  const { kind, version } = frame.sidecar.harness;
  const capabilities = welcomeCapabilities(frame);
  if (!Array.isArray(capabilities)) throw new TypeError("Invalid capabilities");
  // The empty ID is private to a genuinely legacy attachment; never send it.
  return {
    default: "",
    instances: [{
      id: "",
      label: kind,
      kind,
      version,
      status: "connecting",
      capabilities,
    }],
  };
}

function normalizeRoster(roster: HarnessRoster): HarnessRoster {
  const { instances, default: id } = roster;
  const keys = new Set(instances.map(check));
  if (!keys.has(id) || keys.size !== instances.length || keys.has("")) {
    throw new TypeError("Invalid harness roster");
  }
  return { ...roster, instances: instances.map(normalizeInstance) };
}

function check(value: HarnessInstance): string {
  if (
    typeof value.id !== "string" || typeof value.kind !== "string" ||
    typeof value.version !== "string" || typeof value.label !== "string" ||
    typeof value.status !== "string" ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.some((name) => typeof name !== "string")
  ) throw new TypeError("Invalid harness instance");
  return value.id;
}

function normalizeInstance(value: HarnessInstance): HarnessInstance {
  const status = knownHarnessState(value.status);
  return status === value.status ? value : { ...value, status };
}

export function updateHarnesses(
  roster: HarnessRoster,
  frame: Status,
): HarnessRoster {
  if (frame.roster !== undefined) {
    try {
      return normalizeRoster(frame.roster);
    } catch {
      return roster;
    }
  }
  if (frame.target) {
    try {
      check(frame.target);
    } catch {
      return roster;
    }
  }
  const target = frame.target ? normalizeInstance(frame.target) : {
    ...instance(roster)!,
    status: knownHarnessState(frame.state),
    containerTerminal: frame.containerTerminal,
  };
  if (!instance(roster, target.id)) {
    return target.id && frame.target
      ? { ...roster, instances: [...roster.instances, target] }
      : roster;
  }
  return {
    ...roster,
    instances: roster.instances.map((value) =>
      value.id === target.id ? target : value
    ),
  };
}

const executionStatus = {
  connected: "running",
  connecting: "starting",
  reconnecting: "reconnecting",
  unavailable: "unavailable",
} as const;

export type PlaceInstanceStatus = {
  id: string;
  text: string;
  status: typeof executionStatus[keyof typeof executionStatus];
};

export function placeInstanceStatuses(
  roster: HarnessRoster | undefined,
  place: string,
): PlaceInstanceStatus[] {
  return roster?.instances.filter(function atPlace(instance) {
    return instance.place === place;
  }).map(function describe(instance) {
    return describeInstanceStatus(instance);
  }) ?? [];
}

export function adapterInstanceStatuses(
  roster: HarnessRoster | undefined,
  kind: string,
): PlaceInstanceStatus[] {
  return roster?.instances.filter(function forAdapter(instance) {
    return instance.adapterKind === kind;
  }).map(function atPlace(instance) {
    return describeInstanceStatus(
      instance,
      instance.place ? instance.label : "Host",
    );
  }) ?? [];
}

function describeInstanceStatus(
  instance: HarnessInstance,
  label = instance.displayName ?? instance.label,
): PlaceInstanceStatus {
  const quiet = instance.status === "unavailable";
  const status = quiet
    ? instance.problem?.text
      ? `not available here (${instance.problem.text})`
      : "not available here"
    : instance.status;
  return {
    id: instance.id,
    text: `${label}: ${status}`,
    status: executionStatus[instance.status],
  };
}
