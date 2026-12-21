// SPDX-License-Identifier: LGPL-3.0-only
import type { ContainerPaths, TemplatePathEditor } from "@otk/protocol";
import { join } from "@std/path";
import { parse } from "@std/toml";
import { createHash } from "node:crypto";
import type { DockerEnvironment } from "./config.ts";
import { type GitConfig, validateGitConfig } from "./git-config.ts";
import { SHIPPED_TEMPLATE } from "./templates.ts";

export interface ReleaseArtifact {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
}

export type TemplateKind = "bundled" | "injected";

export interface ContainerTemplate {
  readonly name: string;
  readonly label: string;
  readonly image: string;
  readonly network: "host" | "pasta";
  readonly opencode?: ReleaseArtifact;
  readonly claude?: ReleaseArtifact;
  readonly mounts: readonly string[];
  readonly shared: readonly string[];
  readonly readonly: readonly string[];
  readonly opencode_config?: string;
  readonly env: readonly string[];
  readonly git_config?: GitConfig;
}

const primaryPin = "opencode";
const secondaryPin = "claude";

type PrimaryReleasePin = Pick<ContainerTemplate, typeof primaryPin>;

export function isInjected<T extends PrimaryReleasePin>(
  template: T,
): template is T & { readonly [primaryPin]: ReleaseArtifact } {
  return template[primaryPin] !== undefined;
}

export function templateKind(template: PrimaryReleasePin): TemplateKind {
  return isInjected(template) ? "injected" : "bundled";
}

export type LoadedContainerTemplate =
  & TemplatePathEditor
  & (
    | { readonly name: string; readonly template: ContainerTemplate }
    | { readonly name: string; readonly error: string }
  );

export function templateRevision(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function templateFileContent(bytes: Uint8Array) {
  return {
    source: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    ),
    revision: templateRevision(bytes),
  };
}

export function containerTemplatePaths(
  { mounts, shared, readonly }: ContainerPaths,
): ContainerPaths {
  return { mounts, shared, readonly };
}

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
  "kind",
  primaryPin,
  secondaryPin,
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
  field: typeof primaryPin | typeof secondaryPin,
): ReleaseArtifact {
  const input = table(value, ["version", "url", "sha256"], field);
  const version = text(input.version, `${field}.version`, /^\d+\.\d+\.\d+$/);
  if (field === primaryPin && !version.startsWith("2.")) {
    throw new Error(`${field}.version: expected a 2.x release`);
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

function validateTemplateKind(
  kind: unknown,
  hasPrimary: boolean,
  hasSecondary: boolean,
): TemplateKind {
  if (kind !== undefined && kind !== "bundled" && kind !== "injected") {
    throw new Error('kind: expected "bundled" or "injected"');
  }
  const resolvedKind = kind ?? (hasPrimary ? "injected" : "bundled");
  if (resolvedKind === "injected" && !hasPrimary) {
    throw new Error(`${primaryPin}: expected a table`);
  }
  if (kind === "bundled" && (hasPrimary || hasSecondary)) {
    throw new Error(
      `kind "bundled" cannot declare [${primaryPin}] or [${secondaryPin}] release pins`,
    );
  }
  if (hasSecondary && !hasPrimary) {
    throw new Error(
      `${secondaryPin}: requires [${primaryPin}] (injected template)`,
    );
  }
  return resolvedKind;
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
  const primary = input[primaryPin];
  const secondary = input[secondaryPin];
  const kind = validateTemplateKind(
    input.kind,
    primary !== undefined,
    secondary !== undefined,
  );
  const opencode = kind === "injected"
    ? artifact(primary, primaryPin)
    : undefined;
  return {
    name,
    label: text(input.label, "label"),
    image: text(input.image, "image", /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/),
    network,
    ...(opencode ? { opencode } : {}),
    ...(secondary === undefined
      ? {}
      : { claude: artifact(secondary, secondaryPin) }),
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
    source: () => Promise<
      { value: unknown; revision?: string; link?: boolean }
    >,
  ): Promise<LoadedContainerTemplate> => {
    let editor: TemplatePathEditor = {};
    try {
      const { value, revision, link } = await source();
      const template = validateContainerTemplate(value, name);
      editor = {
        paths: containerTemplatePaths(template),
        revision,
        editable: !!revision && !link,
        ...(link
          ? { editError: "Template is a link; edit the target file directly" }
          : {}),
      };
      return {
        name,
        ...editor,
        template: await prepare(template),
      };
    } catch (error) {
      return {
        name,
        ...editor,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
  const shipped = await read(
    SHIPPED_TEMPLATE.name,
    () => Promise.resolve({ value: SHIPPED_TEMPLATE }),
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
          : read(name, async () => {
            const path = join(directory, `${name}.toml`);
            const link = (await Deno.lstat(path)).isSymlink;
            const { source, revision } = templateFileContent(
              await Deno.readFile(path),
            );
            return { value: parseTemplate(source), revision, link };
          })
      ),
    ),
  ];
}
