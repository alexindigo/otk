// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, join, normalize, relative } from "@std/path";
import type { ContainerTemplate } from "./template.ts";

export type DockerEnvironment = Readonly<Record<string, string | undefined>>;

export interface DockerConfig extends ContainerTemplate {
  readonly instance: string;
  readonly home: string;
  readonly data: string;
  readonly releases: string;
}

function absolute(setting: string, value: string, home?: string): string {
  const expanded = value.startsWith("~/") && home
    ? join(home, value.slice(2))
    : value;
  // Podman's -v syntax delimits paths with colons.
  if (!isAbsolute(expanded) || /[:\r\n\0]/.test(expanded)) {
    throw new Error(
      `${setting}: expected an absolute or ~/ path without colons or control characters`,
    );
  }
  const path = normalize(expanded);
  if (
    home && (value.startsWith("~/") || value.startsWith(`${home}/`)) &&
    !includesPath(home, path)
  ) {
    throw new Error(`${setting}: ${value} escapes HOME`);
  }
  return path;
}

function includesPath(directory: string, path: string): boolean {
  const rest = relative(directory, path);
  return rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}

export async function dockerConfig(
  template: ContainerTemplate,
  instance: string,
  env: DockerEnvironment,
): Promise<DockerConfig> {
  const config = resolveDockerConfig(template, instance, env);
  await validateMounts(config);
  return config;
}

export function dockerProfile(instance: string, env: DockerEnvironment) {
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(instance)) {
    throw new Error("instance: must match [a-z][a-z0-9-]{0,23}");
  }
  const home = absolute("HOME", env.HOME ?? "");
  const root = absolute(
    "XDG_DATA_HOME",
    env.XDG_DATA_HOME || join(home, ".local/share"),
  );
  return {
    instance,
    home,
    data: join(root, "otk/instances", instance),
    releases: join(root, "otk/releases"),
  };
}

export function resolveDockerConfig(
  template: ContainerTemplate,
  instance: string,
  env: DockerEnvironment,
): DockerConfig {
  const profile = dockerProfile(instance, env);
  const { home } = profile;
  const mounts = (field: "mounts" | "shared" | "readonly") =>
    template[field].map((path) => absolute(field, path, home));
  return {
    ...template,
    ...profile,
    mounts: mounts("mounts"),
    shared: mounts("shared"),
    readonly: mounts("readonly"),
    opencode_config: template.opencode_config &&
      absolute("opencode_config", template.opencode_config, home),
  };
}

export async function validateMounts(config: DockerConfig): Promise<void> {
  const paths = new Set<string>();
  const db = join(config.home, ".local/share/opencode");
  const control = join(config.data, "otk");
  for (const field of ["mounts", "shared", "readonly"] as const) {
    for (const path of config[field]) {
      if (paths.has(path)) {
        throw new Error(`${field}: duplicate bind path ${path}`);
      }
      paths.add(path);
      if (
        includesPath(path, config.home) || includesPath(path, db) ||
        includesPath(db, path)
      ) {
        throw new Error(
          `${field}: ${path} would replace part of the private home or database`,
        );
      }
      if (includesPath(path, control) || includesPath(control, path)) {
        throw new Error(
          `${field}: ${path} would expose the instance control directory`,
        );
      }
      const stat = await Deno.stat(path).catch((error: unknown) => {
        if (error instanceof Deno.errors.NotFound) {
          throw new Error(`${field}: directory does not exist: ${path}`);
        }
        throw error;
      });
      if (!stat.isDirectory) {
        throw new Error(`${field}: not a directory: ${path}`);
      }
    }
  }
  const extraConfig = config.opencode_config;
  if (extraConfig) {
    if (!paths.values().some((path) => includesPath(path, extraConfig))) {
      throw new Error(
        "opencode_config: file must be inside a mounted directory",
      );
    }
    const stat = await Deno.stat(extraConfig).catch((error: unknown) => {
      if (error instanceof Deno.errors.NotFound) {
        throw new Error(`opencode_config: file does not exist: ${extraConfig}`);
      }
      throw error;
    });
    if (!stat.isFile) {
      throw new Error("opencode_config: not a file");
    }
  }
}
