// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { dirname, join } from "@std/path";
import {
  type DockerConfig,
  type DockerEnvironment,
  dockerLocations,
  resolveDockerConfig,
  templateOf,
} from "./config.ts";
import { writePrivate } from "./registration.ts";
import { renderGitConfigEnv, validateGitConfig } from "./git-config.ts";
import { legacySigningConfig } from "./signing.ts";
import {
  type ContainerTemplate,
  validateContainerTemplate,
} from "./template.ts";

export const validContainerID = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{64}$/.test(id);

export class NeedsRecovery extends Error {}

export interface LaunchSnapshot {
  readonly config: DockerConfig;
  readonly id?: string;
  readonly port: number;
  readonly containerPort?: number;
  readonly password: string;
  readonly stopped: boolean;
  readonly wrapperVersion?: number;
  // Read/write only for containers whose existing Podman label uses schemas 1/2.
  readonly legacy?:
    | { readonly schema: 1 }
    | { readonly schema: 2; readonly compatibility: boolean };
}

export const snapshotFile = (data: string) => join(data, "otk/launch.json");

export async function loadSnapshot(
  profile: Pick<
    DockerConfig,
    "data" | "home" | "instance" | "releases" | "install"
  >,
): Promise<LaunchSnapshot | undefined> {
  const path = snapshotFile(profile.data);
  try {
    const control = await Deno.lstat(dirname(path));
    if (!control.isDirectory) throw new Error();
    const stat = await Deno.lstat(path);
    if (!stat.isFile || (stat.mode! & 0o077) !== 0) throw new Error();
    const {
      schema,
      template,
      home,
      id,
      port,
      containerPort,
      password,
      stopped,
      signing,
      gitConfig,
      wrapperVersion,
    } = parseJson<{
      schema: unknown;
      template: ContainerTemplate;
      home: unknown;
      id?: unknown;
      port: number;
      containerPort?: number;
      password: unknown;
      stopped: unknown;
      signing?: { compatibility?: unknown };
      gitConfig?: unknown;
      wrapperVersion?: number;
    }>(await Deno.readTextFile(path));
    if (
      (schema !== 1 && schema !== 2 && schema !== 3) ||
      typeof home !== "string" ||
      (schema !== 2 && signing !== undefined) ||
      (schema === 2 && typeof signing?.compatibility !== "boolean") ||
      (schema !== 3 && gitConfig !== undefined) ||
      (wrapperVersion !== undefined && (schema !== 3 ||
        !Number.isSafeInteger(wrapperVersion) || wrapperVersion < 1)) ||
      (id !== undefined && !validContainerID(id)) ||
      !Number.isInteger(port) || port < 0 || port > 65535 ||
      (port === 0 && containerPort === undefined) ||
      (containerPort !== undefined && (template?.network !== "pasta" ||
        !Number.isInteger(containerPort) || containerPort <= 0 ||
        containerPort > 65535)) ||
      typeof password !== "string" || !/^[0-9a-f]{64}$/.test(password) ||
      typeof stopped !== "boolean"
    ) throw new Error();
    const legacy: LaunchSnapshot["legacy"] = schema === 3
      ? undefined
      : schema === 2
      ? { schema, compatibility: signing!.compatibility as boolean }
      : { schema };
    const config = resolveDockerConfig(
      validateContainerTemplate(template, template.name, !!legacy),
      profile.instance,
      { HOME: home },
    );
    const { data, releases, install } = profile;
    return {
      config: {
        ...config,
        data,
        releases,
        ...(install ? { install } : {}),
        gitConfig: !legacy
          ? validateGitConfig(gitConfig)
          : legacy.schema === 2 && legacy.compatibility
          ? validateGitConfig(legacySigningConfig)
          : {},
      },
      id,
      port,
      containerPort,
      password,
      stopped,
      ...(wrapperVersion === undefined ? {} : { wrapperVersion }),
      ...(legacy ? { legacy } : {}),
    };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    // Never echo snapshot contents; its environment and password are private.
    throw new NeedsRecovery(
      "Cannot verify the private container launch snapshot",
    );
  }
}

export function saveSnapshot(snapshot: LaunchSnapshot): Promise<void> {
  const { config, legacy, ...generation } = snapshot;
  return writePrivate(
    snapshotFile(config.data),
    JSON.stringify({
      schema: legacy?.schema ?? 3,
      template: templateOf(config),
      home: config.home,
      ...(!legacy
        ? { gitConfig: config.gitConfig }
        : legacy.schema === 2
        ? { signing: { compatibility: legacy.compatibility } }
        : {}),
      ...generation,
    }),
  );
}

/** An immutable Podman label binds the container to the recipe that launched it. */
export async function launchFingerprint(
  { config, port, containerPort, password, legacy, wrapperVersion }:
    LaunchSnapshot,
) {
  return new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([
        config.instance,
        config.data,
        config.home,
        containerPort ?? port,
        password,
        validateContainerTemplate(templateOf(config), config.name, !!legacy),
        ...(!legacy
          ? [3, renderGitConfigEnv(config.gitConfig)]
          : legacy.schema === 2
          ? [2, legacy.compatibility]
          : []),
        ...(wrapperVersion === undefined ? [] : [wrapperVersion]),
      ])),
    ),
  ).toHex();
}

/** Recover the profile without depending on today's TOML or mount availability. */
export async function recordedDockerConfig(
  instance: string,
  env: DockerEnvironment,
): Promise<DockerConfig | undefined> {
  return (await loadSnapshot(dockerLocations(instance, env)))?.config;
}
