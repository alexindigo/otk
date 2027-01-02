// SPDX-License-Identifier: LGPL-3.0-only
import { Buffer } from "node:buffer";
import type { ServiceConfig } from "./core/mod.ts";
import { harnessDb, type OpencodeV1Config } from "@otk/harness-opencode-v1";
import {
  type DiscoveredService,
  discoverV2,
  probeVersion,
  serviceFile,
  serviceRegistrationPath,
} from "@otk/harness-opencode-v2-server";
import { type Harness, HarnessError, type HarnessSink } from "@otk/harness";
import {
  type DockerConfig,
  dockerConfig,
  dockerConfigForProfile,
  dockerDigestPath,
  dockerDisplayName,
  dockerPaths,
  type DockerProfile,
  legacyDockerProfile,
  type LoadedContainerTemplate,
  NeedsRecovery,
  recordedDockerConfig,
} from "@otk/containers";
import { OperationFailure, OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { hostedFailure } from "./core/reports/contract-failure.ts";

function notAvailable(): Promise<never> {
  return Promise.reject(
    new HarnessError("unavailable", "No adapter is available here."),
  );
}

function noEffect(): Promise<void> {
  return Promise.resolve();
}

function startWithoutAdapter(sink: HarnessSink): Promise<void> {
  sink.connection("unavailable");
  sink.bootstrapComplete();
  return Promise.resolve();
}

function noSubscriptions(): void {}

function emptySessionList(): ReturnType<Harness["core"]["listSessions"]> {
  return Promise.resolve({ items: [], older: null, generation: "none" });
}

/** Compatibility for consumers of the old default-harness port, not an instance. */
export const noHarness: Harness = Object.freeze({
  core: Object.freeze({
    kind: "none",
    version: "",
    start: startWithoutAdapter,
    stop: noEffect,
    subscriptions: noSubscriptions,
    identities: notAvailable,
    getSession: notAvailable,
    listSessions: emptySessionList,
    listChildren: notAvailable,
    listMessages: notAvailable,
    createSession: notAvailable,
  }),
  capabilities: Object.freeze({}),
});

type StockHarnessSelection =
  | { kind: "opencode-v1"; version: string }
  | { kind: "opencode-v2-server"; service?: DiscoveredService; file: string };
export type HarnessSelection =
  | (StockHarnessSelection & { templateError?: string })
  | { kind: "opencode-in-docker"; config: DockerConfig };

type HostInstance = {
  id: "host";
  digestStatePath: string;
  upgradeOwner: "host";
  placementRole: "default";
  protectedLocalPaths: readonly string[];
};
type RegisteredNative = { serviceFile: string; db: string };

/** Private boot inputs, not operator config or a wire projection. */
export type InstanceDescriptor = Readonly<
  | (HostInstance & {
    kind: "opencode-v1";
    native: OpencodeV1Config["harness"];
    pluginNamespace: "opencode-v1";
  })
  | (HostInstance & {
    kind: "opencode-v2-server";
    native: RegisteredNative & { initialService?: DiscoveredService };
    pluginNamespace: "opencode-v2-server";
  })
  | {
    id: string;
    kind: "opencode-in-docker";
    displayName?: string;
    docker: DockerConfig;
    profile: DockerProfile;
    native: RegisteredNative;
    digestStatePath: string;
    pluginNamespace?: "opencode-in-docker";
    upgradeOwner: null;
    placementRole: DockerProfile["owner"]["kind"];
    protectedLocalPaths: readonly string[];
  }
>;

/** Preserve legacy storage and native locators after selection has settled. */
export function describeInstance(
  cfg: Pick<ServiceConfig, "state" | "harness">,
  selected: HarnessSelection,
  env: Record<string, string>,
): InstanceDescriptor {
  const kind = selected.kind;
  if (kind === "opencode-in-docker") {
    return describeContainer(
      cfg.state.path,
      legacyDockerProfile(selected.config),
      env,
      selected.config,
    );
  }

  const registration = kind === "opencode-v2-server"
    ? selected.file
    : serviceRegistrationPath(env);
  const host: HostInstance = {
    id: "host",
    digestStatePath: cfg.state.path,
    upgradeOwner: "host",
    placementRole: "default",
    protectedLocalPaths: registration ? [registration] : [],
  };
  const db = harnessDb(cfg, env);
  if (kind === "opencode-v2-server") {
    return {
      ...host,
      kind,
      native: {
        serviceFile: selected.file,
        db,
        ...(selected.service ? { initialService: selected.service } : {}),
      },
      pluginNamespace: kind,
    };
  }
  const { type: _type, ...harness } = cfg.harness;
  return {
    ...host,
    kind,
    native: { ...harness, db },
    pluginNamespace: kind,
  };
}

export function describeContainer(
  statePath: string,
  profile: DockerProfile,
  env: Record<string, string>,
  docker = dockerConfigForProfile(profile, env),
): Extract<InstanceDescriptor, { kind: "opencode-in-docker" }> {
  const { activeServiceFile, serviceFile, db } = dockerPaths(docker);
  return {
    id: profile.key,
    kind: "opencode-in-docker",
    displayName: dockerDisplayName,
    docker,
    profile,
    native: { serviceFile: activeServiceFile, db },
    protectedLocalPaths: [activeServiceFile, serviceFile],
    digestStatePath: dockerDigestPath(statePath, profile.key),
    ...(profile.key === OTHER_CONTAINER_PROGRAM
      ? { pluginNamespace: "opencode-in-docker" as const }
      : {}),
    upgradeOwner: null,
    placementRole: profile.owner.kind,
  };
}

export async function selectStartupHarness(
  config: ServiceConfig["harness"],
  env: Record<string, string | undefined>,
  templates: readonly LoadedContainerTemplate[],
  setting?: { container: boolean; template: string },
  signal?: AbortSignal,
): Promise<HarnessSelection> {
  if (!setting?.container) return await selectHarness(config, env, signal);
  const choice = templates.find(({ name }) => name === setting.template);
  // In the singleton rollout, the profile still uses its recorded recipe
  // even if the TOML changed or disappeared. A different valid template
  // does not replace that profile in place.
  try {
    const recorded = await recordedDockerConfig(OTHER_CONTAINER_PROGRAM, env);
    if (
      recorded &&
      (recorded.name === setting.template || (choice && "template" in choice))
    ) {
      signal?.throwIfAborted();
      return { kind: "opencode-in-docker", config: recorded };
    }
  } catch (error) {
    if (!(error instanceof NeedsRecovery) && !(!env.HOME && !choice)) {
      throw error;
    }
    // A valid choice lets the Docker wrapper report needs-recovery itself.
  }
  if (choice && "template" in choice) {
    const config = await dockerConfig(
      choice.template,
      OTHER_CONTAINER_PROGRAM,
      env,
    );
    signal?.throwIfAborted();
    return { kind: "opencode-in-docker", config };
  }
  return {
    ...await selectHarness(config, env, signal),
    templateError: choice
      ? `Container template "${setting.template}": ${choice.error}`
      : `Container template "${setting.template}" not found`,
  };
}

/** Transient discovery failures keep the registered backend's supervised
 * reconnect lifetime available instead of aborting boot before HTTP startup. */
export function isTransientRegisteredSelectionFailure(error: unknown): boolean {
  const failure = hostedFailure(error);
  if (!(failure instanceof OperationFailure)) return false;
  if (failure.code === "no-server") return true;
  return failure.code === "discovery" &&
    typeof failure.facts?.reason === "string" &&
    failure.facts.reason.includes("changed during discovery");
}

/** Application boundary owns paths/config; no adapter reads process env. */
type HostAdmission = { registered: boolean; fallback: boolean };

export async function selectHarness(
  config: ServiceConfig["harness"],
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<StockHarnessSelection>;
export async function selectHarness(
  config: ServiceConfig["harness"],
  env: Record<string, string | undefined>,
  signal: AbortSignal | undefined,
  enabled: HostAdmission,
): Promise<StockHarnessSelection | undefined>;
export async function selectHarness(
  config: ServiceConfig["harness"],
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
  enabled?: HostAdmission,
): Promise<StockHarnessSelection | undefined> {
  const type = config.type === "opencode1" ? "opencode-v1" : config.type;
  let missingRegistration: string | undefined;
  if (!["auto", "opencode-v1", "opencode-v2-server"].includes(type)) {
    throw new HarnessError(
      "config",
      `harness.type (OTK_HARNESS_TYPE): unsupported backend ${type}`,
    );
  }
  if (type !== "opencode-v1") {
    if (enabled?.registered === false) {
      if (type !== "auto") return undefined;
    } else {
      const file = serviceFile(env);
      let missing = false;
      try {
        await Deno.stat(file);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) missing = true;
        else {throw new HarnessError(
            "discovery",
            `Cannot read the opencode service registration ${file}.`,
          );}
      }
      if (!missing || type === "opencode-v2-server") {
        let service: DiscoveredService | undefined;
        try {
          service = await discoverV2(file, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (!isTransientRegisteredSelectionFailure(error)) throw error;
        }
        return {
          kind: "opencode-v2-server",
          ...(service ? { service } : {}),
          file,
        };
      }
      missingRegistration = file;
    }
  }
  if (enabled?.fallback === false) return undefined;
  const headers: HeadersInit = config.password
    ? {
      authorization: "Basic " +
        Buffer.from(`${config.username}:${config.password}`, "utf8").toString(
          "base64",
        ),
    }
    : {};
  let probe;
  try {
    probe = await probeVersion(
      {
        url: config.url,
        source: {
          kind: config.password ? "config" : "none",
          fallback: type === "auto",
        },
        missingRegistration,
      },
      headers,
      signal,
    );
  } catch (error) {
    signal?.throwIfAborted();
    const failure = hostedFailure(error);
    // An explicit backend selection is not a readiness gate. Keep V1's cached
    // metadata and reconnect lifetime available while native health is unknown.
    // A positively detected V2 mismatch still rejects below; 401 stays plain.
    if (
      type === "opencode-v1" &&
      !(failure instanceof OperationFailure &&
        failure.code === "authentication")
    ) {
      return { kind: "opencode-v1", version: "unknown" };
    }
    throw error;
  }
  if (probe.kind !== "opencode-v1") {
    throw new HarnessError(
      "version",
      `Detected opencode V2 (${probe.version}). Use harness.type="auto" or "opencode-v2-server" with its local service registration.`,
    );
  }
  return { kind: "opencode-v1", version: probe.version };
}
