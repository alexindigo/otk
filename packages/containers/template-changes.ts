// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DockerConfig,
  resolveDockerConfig,
  validateMounts,
} from "./config.ts";
import type { GitConfig } from "./git-config.ts";
import type { PathOverride } from "./path-overrides.ts";
import { legacyCompatibilityMount } from "./signing.ts";
import type { LaunchSnapshot } from "./snapshot.ts";
import {
  type LoadedContainerTemplate,
  type ReleaseArtifact,
  templateKind,
} from "./template.ts";

export type TemplateUpdate =
  | { readonly config: DockerConfig; readonly changes: readonly string[] }
  | { readonly error: string };

/** Compare effective launch settings, keeping plain env values and release URLs private. */
export function templateChanges(
  before: DockerConfig,
  after: DockerConfig,
  imageDrifted?: boolean,
): string[] {
  const changes: string[] = [];
  const displayPath = (path: string) =>
    path.startsWith(`${before.home}/`)
      ? `~${path.slice(before.home.length)}`
      : path;
  for (
    const [field, label] of [
      ["mounts", "mount"],
      ["shared", "shared mount"],
      ["readonly", "read-only mount"],
    ] as const
  ) {
    for (const path of before[field]) {
      if (!after[field].includes(path)) {
        changes.push(`- ${label} ${displayPath(path)}`);
      }
    }
    for (const path of after[field]) {
      if (!before[field].includes(path)) {
        changes.push(`+ ${label} ${displayPath(path)}`);
      }
    }
  }
  // The first workspace is also the initial working directory.
  if (
    before.mounts[0] !== after.mounts[0] &&
    before.mounts.includes(after.mounts[0]) &&
    after.mounts.includes(before.mounts[0])
  ) {
    changes.push(`Working directory: ${displayPath(after.mounts[0])}`);
  }
  if (before.image !== after.image) changes.push(`Image: ${after.image}`);
  else if (imageDrifted) changes.push("Image updated");
  if (before.network !== after.network) {
    changes.push(`Network: ${after.network}`);
  }
  if (before.opencode_config !== after.opencode_config) {
    changes.push("OpenCode config changed");
  }
  if (
    JSON.stringify(before.env.toSorted()) !==
      JSON.stringify(after.env.toSorted())
  ) {
    changes.push("Environment changed");
  }
  changes.push(...gitConfigChanges(before.gitConfig, after.gitConfig));
  function sameRelease(a?: ReleaseArtifact, b?: ReleaseArtifact) {
    return a?.version === b?.version && a?.url === b?.url &&
      a?.sha256 === b?.sha256;
  }
  const kind = templateKind(after);
  if (templateKind(before) !== kind) {
    changes.push(`Template kind: ${kind}`);
  } else {
    if (!sameRelease(before.opencode, after.opencode)) {
      changes.push("OpenCode release pin changed");
    }
    if (!sameRelease(before.claude, after.claude)) {
      changes.push("Claude Code release pin changed");
    }
  }
  return changes;
}

function gitConfigChanges(before: GitConfig, after: GitConfig): string[] {
  const changes: string[] = [];
  for (
    const key of new Set([...Object.keys(before), ...Object.keys(after)].sort())
  ) {
    if (before[key] === after[key]) continue;
    // Git config can contain credentials or private endpoints. Show values only
    // for the two default settings that describe the format and signer path.
    const details = key === "gpg.format" || key === "gpg.ssh.program";
    if (Object.hasOwn(before, key)) {
      changes.push(`- git ${key}${details ? `=${before[key]}` : ""}`);
    }
    if (Object.hasOwn(after, key)) {
      changes.push(`+ git ${key}${details ? `=${after[key]}` : ""}`);
    }
  }
  return changes;
}

export async function templateUpdate(
  snapshot: LaunchSnapshot | undefined,
  catalog: readonly LoadedContainerTemplate[],
  wrapperVersion?: number,
  overrides?: readonly PathOverride[],
  checkImage?: (id: string, image: string) => Promise<boolean>,
): Promise<TemplateUpdate | undefined> {
  if (!snapshot) return;
  const { name, instance, home, data, releases, install } = snapshot.config;
  const entry = catalog.find((item) => item.name === name);
  if (!entry) return { error: `Container template ${name} not found` };
  if ("error" in entry) return { error: entry.error };
  try {
    const config = {
      ...resolveDockerConfig(
        entry.template,
        instance,
        { HOME: home },
        overrides,
      ),
      data,
      releases,
      install,
    };
    await validateMounts(config);
    const imageDrifted = snapshot.id && snapshot.config.image === config.image
      ? await checkImage?.(snapshot.id, snapshot.config.image)
      : undefined;
    const changes = templateChanges(snapshot.config, config, imageDrifted);
    if (
      wrapperVersion !== undefined && snapshot.wrapperVersion !== wrapperVersion
    ) {
      changes.push("Git signing wrapper changed");
    }
    if (snapshot.legacy?.schema === 2 && snapshot.legacy.compatibility) {
      changes.push(`- mount ${legacyCompatibilityMount}`);
    }
    if (changes.length) return { config, changes };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
