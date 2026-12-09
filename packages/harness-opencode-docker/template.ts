// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { parse } from "@std/toml";
import type { DockerEnvironment } from "./config.ts";
import { type GitConfig, validateGitConfig } from "./git-config.ts";
import { OPENCODE_VERSION, SHIPPED_TEMPLATE } from "./templates.ts";

export interface ReleaseArtifact {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
}

export interface ContainerTemplate {
  readonly name: string;
  readonly label: string;
  readonly image: string;
  readonly network: "host" | "pasta";
  readonly opencode: ReleaseArtifact;
  readonly claude?: ReleaseArtifact;
  readonly mounts: readonly string[];
  readonly shared: readonly string[];
  readonly readonly: readonly string[];
  readonly opencode_config?: string;
  readonly env: readonly string[];
  readonly git_config?: GitConfig;
}

export const containerPathFields = ["mounts", "shared", "readonly"] as const;
export type ContainerPathField = typeof containerPathFields[number];

export type LoadedContainerTemplate =
  | { readonly name: string; readonly template: ContainerTemplate }
  | { readonly name: string; readonly error: string };

const reserved = new Set([
  "HOME",
  "OPENCODE_PASSWORD",
  "OTK_OPENCODE_SERVER",
  "OPENCODE_DB",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
]);
const fields = [
  "name",
  "label",
  "image",
  "network",
  "opencode",
  "claude",
  "mounts",
  "shared",
  "readonly",
  "opencode_config",
  "env",
  "git_config",
];
const namePattern = /^[a-z][a-z0-9-]*$/;

function table(
  value: unknown,
  fields: readonly string[],
  field: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field}: expected a table`);
  }
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    throw new Error(`${field}: unknown setting`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, pattern = /\S/): string {
  if (
    typeof value !== "string" || !pattern.test(value) || /[\r\n\0]/.test(value)
  ) {
    throw new Error(`${field}: invalid or missing value`);
  }
  return value;
}

function list(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${field}: expected a list of strings`);
  }
  return value.map((entry: unknown) => text(entry, field));
}

function artifact(
  value: unknown,
  field: "opencode" | "claude",
): ReleaseArtifact {
  const input = table(value, ["version", "url", "sha256"], field);
  const version = text(input.version, `${field}.version`, /^\d+\.\d+\.\d+$/);
  if (field === "opencode" && version !== OPENCODE_VERSION) {
    throw new Error(`opencode.version: expected ${OPENCODE_VERSION}`);
  }
  const url = text(input.url, `${field}.url`);
  if (URL.parse(url)?.protocol !== "https:") {
    throw new Error(`${field}.url: expected an HTTPS URL`);
  }
  return {
    version,
    url,
    sha256: text(input.sha256, `${field}.sha256`, /^[a-f0-9]{64}$/),
  };
}

export function validateContainerTemplate(
  value: unknown,
  filename: string,
  // Private snapshots created before git_config can contain raw Git env.
  allowLegacyGitEnv = false,
): ContainerTemplate {
  const input = table(value, fields, "template");
  const name = text(input.name, "name", namePattern);
  if (name !== filename) {
    throw new Error("name: must match the filename without .toml");
  }
  const network = input.network;
  if (network !== "host" && network !== "pasta") {
    throw new Error('network: expected "host" or "pasta"');
  }
  const env = list(input.env, "env");
  const keys = new Set<string>();
  for (const entry of env) {
    const key = /^([a-zA-Z_][a-zA-Z0-9_]*)=/.exec(entry)?.[1];
    if (!key) throw new Error("env: expected single-line KEY=VALUE pairs");
    if (key.startsWith("GIT_CONFIG_") && !allowLegacyGitEnv) {
      throw new Error(`env: ${key} is reserved; use git_config`);
    }
    if (reserved.has(key) || keys.has(key)) {
      throw new Error(`env: reserved or duplicate key ${key}`);
    }
    keys.add(key);
  }
  const mounts = list(input.mounts, "mounts");
  if (!mounts.length) {
    throw new Error("mounts: requires at least one workspace directory");
  }
  return {
    name,
    label: text(input.label, "label"),
    image: text(input.image, "image", /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/),
    network,
    opencode: artifact(input.opencode, "opencode"),
    ...(input.claude === undefined
      ? {}
      : { claude: artifact(input.claude, "claude") }),
    mounts,
    shared: list(input.shared, "shared"),
    readonly: list(input.readonly, "readonly"),
    opencode_config:
      input.opencode_config === undefined || input.opencode_config === ""
        ? undefined
        : text(input.opencode_config, "opencode_config"),
    env,
    ...(input.git_config === undefined
      ? {}
      : { git_config: validateGitConfig(input.git_config) }),
  };
}

export function parseTemplate(source: string): unknown {
  try {
    return parse(source);
  } catch {
    // Parser errors can echo source containing environment values.
    throw new Error("Invalid TOML syntax");
  }
}

export function containerTemplateDirectory(env: DockerEnvironment): string {
  return join(
    env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config"),
    "otk/templates",
  );
}

export async function readContainerTemplates(
  env: DockerEnvironment,
  prepare: (template: ContainerTemplate) => Promise<ContainerTemplate>,
): Promise<LoadedContainerTemplate[]> {
  const read = async (
    name: string,
    source: () => Promise<unknown>,
  ): Promise<LoadedContainerTemplate> => {
    try {
      return {
        name,
        template: await prepare(
          validateContainerTemplate(await source(), name),
        ),
      };
    } catch (error) {
      return {
        name,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
  const shipped = await read(
    SHIPPED_TEMPLATE.name,
    () => Promise.resolve(SHIPPED_TEMPLATE),
  );
  const directory = containerTemplateDirectory(env);
  const names: string[] = [];
  try {
    for await (const file of Deno.readDir(directory)) {
      if ((file.isFile || file.isSymlink) && file.name.endsWith(".toml")) {
        names.push(file.name.slice(0, -5));
      }
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [shipped];
    return [shipped, {
      name: "*.toml",
      error: `Cannot read templates in ${directory}`,
    }];
  }
  return [
    shipped,
    ...await Promise.all(
      names.sort().map((name) =>
        name === SHIPPED_TEMPLATE.name
          ? {
            name: `${name}.toml`,
            error: "Name is reserved for the shipped template",
          }
          : read(name, async () =>
            parseTemplate(
              await Deno.readTextFile(join(directory, `${name}.toml`)),
            ))
      ),
    ),
  ];
}
