// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "@std/path";
import { createHash } from "node:crypto";
import { type ContainerPathField, containerPathFields } from "@otk/protocol";
import { type GitConfig, mergeGitConfig } from "./git-config.ts";
import { applyPathOverrides, type PathOverride } from "./path-overrides.ts";
import { type PodmanRunner, runPodman } from "./podman.ts";
import { removeFile, writePrivate } from "./registration.ts";
import {
  type ContainerTemplate,
  type LoadedContainerTemplate,
  readContainerTemplates,
  validateContainerTemplate,
} from "./template.ts";
import { seedUpgradeHome } from "./upgrade-seed.ts";

export type DockerEnvironment = Readonly<Record<string, string | undefined>>;

export interface DockerConfig extends ContainerTemplate {
  readonly instance: string;
  readonly home: string;
  readonly data: string;
  readonly releases: string;
  readonly install?: string;
  readonly gitConfig: GitConfig;
}

type ProfileOwner =
  | Readonly<{ kind: "program" | "project"; id: string }>
  | { readonly kind: "other" };

export interface DockerProfile {
  readonly key: string;
  readonly owner: ProfileOwner;
  readonly templateSnapshot: ContainerTemplate;
  readonly dataDir: string;
  readonly generation: number;
  readonly install?: string;
  readonly staged?: boolean;
}

export function dockerPrivateHome(dataDir: string): string {
  return join(dataDir, "home");
}

const profileKey = /^p-[a-f0-9]{20}$/;
const profileFile = "profile.json";
const stagedProfileFile = "profile.pending.json";
const shortID = () => crypto.getRandomValues(new Uint8Array(10)).toHex();
const installation = (statePath: string) =>
  createHash("sha256").update(resolve(statePath)).digest("hex");

export function dockerDigestPath(statePath: string, key: string): string {
  return join(statePath, "container-digests", key);
}

export function legacyDockerProfile(config: DockerConfig): DockerProfile {
  return {
    key: "other",
    owner: { kind: "other" },
    templateSnapshot: templateOf(config),
    dataDir: config.data,
    generation: 1,
  };
}

export function templateOf(
  {
    instance: _,
    home: _home,
    data: _data,
    releases: _releases,
    install: _install,
    gitConfig: _gitConfig,
    ...template
  }: DockerConfig,
): ContainerTemplate {
  return template;
}

function profileRecord(owner: ProfileOwner, generation: number): {
  owner: ProfileOwner;
  generation: number;
} {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("Invalid container profile generation");
  }
  if (owner?.kind === "other") return { owner: { kind: "other" }, generation };
  if (
    (owner?.kind !== "program" && owner?.kind !== "project") ||
    typeof owner.id !== "string" || !owner.id.trim()
  ) throw new Error("Invalid container profile owner");
  return { owner: { kind: owner.kind, id: owner.id }, generation };
}

/** Standalone constructor for callers with no execution-path handover. */
export function createDockerProfile(
  template: ContainerTemplate,
  owner: ProfileOwner,
  generation: number,
  statePath: string,
  env: DockerEnvironment,
  runner: PodmanRunner = runPodman,
  nextID: () => string = shortID,
  options?: { staged?: boolean },
): Promise<DockerProfile> {
  return writeDockerProfile(
    template,
    owner,
    generation,
    statePath,
    env,
    profileFile,
    runner,
    nextID,
    options,
  );
}

/** The launch path stages a private record before handing over scope defaults.
 * Only the committed handover can publish it to normal discovery. */
export async function createMaterializedDockerProfile(
  template: ContainerTemplate,
  owner: ProfileOwner,
  generation: number,
  statePath: string,
  env: DockerEnvironment,
  options: {
    signal: AbortSignal;
    materialize(instance: string): void | Promise<void>;
    runner?: PodmanRunner;
    nextID?: () => string;
    staged?: boolean;
    sourceHome?: string;
  },
): Promise<DockerProfile> {
  const {
    signal,
    materialize,
    runner = runPodman,
    nextID = shortID,
    staged,
    sourceHome,
  } = options;
  signal.throwIfAborted();
  const profile = await writeDockerProfile(
    template,
    owner,
    generation,
    statePath,
    env,
    stagedProfileFile,
    runner,
    nextID,
    staged ? { staged: true } : undefined,
  );
  signal.throwIfAborted();
  if (sourceHome) {
    await seedUpgradeHome(sourceHome, dockerPrivateHome(profile.dataDir));
    signal.throwIfAborted();
  }
  await materialize(profile.key);
  signal.throwIfAborted();
  await finalizeDockerProfile(profile);
  return profile;
}

async function finalizeDockerProfile(profile: DockerProfile): Promise<void> {
  const control = join(profile.dataDir, "otk");
  const staged = join(control, stagedProfileFile);
  // Publish atomically without replacing an existing finalized manifest.
  await Deno.link(staged, join(control, profileFile));
  await removeFile(staged);
}

/** Reserve the data directory atomically; placement policy stays with OTK. */
async function writeDockerProfile(
  template: ContainerTemplate,
  owner: ProfileOwner,
  generation: number,
  statePath: string,
  env: DockerEnvironment,
  filename: typeof profileFile | typeof stagedProfileFile,
  runner: PodmanRunner,
  nextID: () => string,
  options?: { staged?: boolean },
): Promise<DockerProfile> {
  const record = profileRecord(owner, generation);
  const staged = options?.staged === true ? { staged: true as const } : {};
  const home = absolute("HOME", env.HOME ?? "");
  const root = join(storageRoot(home, env), "instances");
  const templateSnapshot = resolveTemplatePaths(
    validateContainerTemplate(template, template.name),
    home,
  );
  await checkMounts(templateSnapshot, home, root);
  const install = installation(statePath);
  await Deno.mkdir(root, { recursive: true });
  while (true) {
    const key = `p-${nextID()}`;
    if (!profileKey.test(key)) throw new Error("Invalid container profile key");
    const { data: dataDir } = dockerLocations(key, env);
    try {
      await Deno.lstat(dockerDigestPath(statePath, key));
      continue;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const exists = await runner(["container", "exists", `otk-oc-${key}`]);
    if (exists.code === 0) continue;
    if (exists.code !== 1) {
      throw new Error("Cannot check container name availability");
    }
    try {
      await Deno.mkdir(dataDir, { mode: 0o700 });
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) continue;
      throw error;
    }
    const control = join(dataDir, "otk");
    await Deno.mkdir(control, { mode: 0o700 });
    await writePrivate(
      join(control, filename),
      JSON.stringify({
        schema: 1,
        key,
        ...record,
        ...staged,
        install,
        templateSnapshot,
      }),
    );
    return { key, ...record, ...staged, install, templateSnapshot, dataDir };
  }
}

export async function loadDockerProfile(
  key: string,
  statePath: string,
  env: DockerEnvironment,
): Promise<DockerProfile> {
  if (!profileKey.test(key)) throw new Error("Invalid container profile key");
  try {
    const profile = await readDockerProfile(key, statePath, env, profileFile);
    if (!profile || profile === "foreign") throw new Error();
    return profile;
  } catch {
    throw new Error(
      "Cannot verify the private container profile for this installation",
    );
  }
}

/** Distinguish absent from foreign: an existing final record takes precedence. */
async function readDockerProfile(
  key: string,
  statePath: string,
  env: DockerEnvironment,
  filename: typeof profileFile | typeof stagedProfileFile,
): Promise<DockerProfile | "foreign" | undefined> {
  const { data: dataDir } = dockerLocations(key, env);
  const control = join(dataDir, "otk");
  const file = join(control, filename);
  let stat;
  try {
    stat = await Deno.lstat(file);
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return;
    throw cause;
  }
  if (
    !stat.isFile || (stat.mode! & 0o077) !== 0 ||
    !(await Deno.lstat(dataDir)).isDirectory ||
    !(await Deno.lstat(control)).isDirectory
  ) {
    throw new Error(
      "Cannot verify the private container profile for this installation",
    );
  }
  const saved = parseJson<
    Pick<
      DockerProfile,
      "owner" | "generation" | "key" | "install" | "staged" | "templateSnapshot"
    > & { schema: unknown }
  >(await Deno.readTextFile(file));
  const install = installation(statePath);
  if (saved.install !== install) return "foreign";
  if (
    saved.schema !== 1 || saved.key !== key ||
    (saved.staged !== undefined && typeof saved.staged !== "boolean")
  ) {
    throw new Error(
      "Cannot verify the private container profile for this installation",
    );
  }
  return {
    key,
    ...profileRecord(saved.owner, saved.generation),
    ...(typeof saved.staged === "boolean" ? { staged: saved.staged } : {}),
    install,
    dataDir,
    templateSnapshot: validateContainerTemplate(
      saved.templateSnapshot,
      saved.templateSnapshot.name,
      true,
    ),
  };
}

/** Atomically update the staged flag on a verified private profile record. */
async function setDockerProfileStaged(
  profile: DockerProfile,
  staged: boolean,
): Promise<DockerProfile> {
  if (!profileKey.test(profile.key)) {
    throw new Error("Invalid container profile key");
  }
  const control = join(profile.dataDir, "otk");
  const file = join(control, profileFile);
  let saved: Record<string, unknown>;
  try {
    if (
      !(await Deno.lstat(profile.dataDir)).isDirectory ||
      !(await Deno.lstat(control)).isDirectory
    ) {
      throw new Error();
    }
    const stat = await Deno.lstat(file);
    if (!stat.isFile || (stat.mode! & 0o077) !== 0) throw new Error();
    saved = parseJson(await Deno.readTextFile(file));
    if (
      saved.schema !== 1 || saved.key !== profile.key ||
      (profile.install !== undefined && saved.install !== profile.install) ||
      (saved.staged !== undefined && typeof saved.staged !== "boolean")
    ) {
      throw new Error();
    }
  } catch {
    throw new Error(
      "Cannot verify the private container profile for this installation",
    );
  }
  await writePrivate(file, JSON.stringify({ ...saved, staged }));
  return { ...profile, staged };
}

/** Atomically clear the staged flag on a verified private profile record. */
export function promoteDockerProfile(
  profile: DockerProfile,
): Promise<DockerProfile> {
  return setDockerProfileStaged(profile, false);
}

/** Atomically mark a verified private profile record staged again (e.g. empty cancelled upgrade target). */
export function demoteDockerProfile(
  profile: DockerProfile,
): Promise<DockerProfile> {
  return setDockerProfileStaged(profile, true);
}

/** Only this installation's private records can contribute runtime descriptors. */
export async function recordedDockerProfiles(
  statePath: string,
  env: DockerEnvironment,
  invalid: (key: string, cause: unknown) => void,
  materialized?: (
    instances: readonly string[],
  ) => ReadonlySet<string> | Promise<ReadonlySet<string>>,
): Promise<DockerProfile[]> {
  const root = dirname(dockerLocations("other", env).data);
  const profiles: DockerProfile[] = [];
  const staged: DockerProfile[] = [];
  try {
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory || !profileKey.test(entry.name)) continue;
      try {
        const profile = await readDockerProfile(
          entry.name,
          statePath,
          env,
          profileFile,
        );
        if (profile === "foreign") continue;
        if (profile) profiles.push(profile);
        else if (materialized) {
          const pending = await readDockerProfile(
            entry.name,
            statePath,
            env,
            stagedProfileFile,
          );
          if (pending && pending !== "foreign") staged.push(pending);
        }
      } catch (error) {
        invalid(entry.name, error);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (materialized && staged.length) {
    await recoverDockerProfiles(staged, materialized, profiles, invalid);
  }
  return profiles;
}

async function recoverDockerProfiles(
  staged: readonly DockerProfile[],
  materialized: (
    instances: readonly string[],
  ) => ReadonlySet<string> | Promise<ReadonlySet<string>>,
  profiles: DockerProfile[],
  invalid: (key: string, cause: unknown) => void,
): Promise<void> {
  let committed: ReadonlySet<string>;
  try {
    committed = await materialized(staged.map(({ key }) => key));
  } catch (cause) {
    // A failed startup proof must not hide independently finalized profiles.
    invalid("profile-paths", cause);
    return;
  }
  for (const profile of staged) {
    if (!committed.has(profile.key)) continue;
    try {
      await finalizeDockerProfile(profile);
      profiles.push(profile);
    } catch (cause) {
      invalid(profile.key, cause);
    }
  }
}

export function dockerConfigForProfile(
  profile: DockerProfile,
  env: DockerEnvironment,
  template = profile.templateSnapshot,
  overrides?: readonly PathOverride[],
): DockerConfig {
  const cfg = resolveDockerConfig(template, profile.key, env, overrides);
  if (cfg.data !== profile.dataDir) {
    throw new Error("Container profile data directory changed");
  }
  return { ...cfg, install: profile.install };
}

function absolute(setting: string, value: string, home?: string): string {
  const expanded = value.startsWith("~/") && home
    ? join(home, value.slice(2))
    : value;
  // Podman's -v syntax delimits paths with colons.
  if (!isAbsolute(expanded) || /[:\p{Cc}]/u.test(value)) {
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

export function containerPathKey(home: string): (path: string) => string {
  return (path) => absolute("Path", path, home);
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

function storageRoot(home: string, env: DockerEnvironment): string {
  return join(
    absolute("XDG_DATA_HOME", env.XDG_DATA_HOME || join(home, ".local/share")),
    "otk",
  );
}

export function dockerLocations(instance: string, env: DockerEnvironment) {
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(instance)) {
    throw new Error("instance: must match [a-z][a-z0-9-]{0,23}");
  }
  const home = absolute("HOME", env.HOME ?? "");
  const root = storageRoot(home, env);
  return {
    instance,
    home,
    data: join(root, "instances", instance),
    releases: join(root, "releases"),
  };
}

export function resolveDockerConfig(
  template: ContainerTemplate,
  instance: string,
  env: DockerEnvironment,
  overrides?: readonly PathOverride[],
): DockerConfig {
  const locations = dockerLocations(instance, env);
  const effective = overrides?.length
    ? applyPathOverrides(template, overrides, containerPathKey(locations.home))
    : template;
  return {
    ...resolveTemplatePaths(effective, locations.home),
    ...locations,
    gitConfig: mergeGitConfig(locations.home, template.git_config),
  };
}

function resolveTemplatePaths(
  template: ContainerTemplate,
  home: string,
): ContainerTemplate {
  const mounts = (field: "mounts" | "shared" | "readonly") =>
    template[field].map((path) => absolute(field, path, home));
  return {
    ...template,
    mounts: mounts("mounts"),
    shared: mounts("shared"),
    readonly: mounts("readonly"),
    opencode_config: template.opencode_config &&
      absolute("opencode_config", template.opencode_config, home),
  };
}

/** Validate catalog values without assigning a profile or creating any state. */
export function loadContainerTemplates(
  env: DockerEnvironment,
): Promise<LoadedContainerTemplate[]> {
  return readContainerTemplates(env, async (template) => {
    const home = absolute("HOME", env.HOME ?? "");
    const resolved = resolveTemplatePaths(template, home);
    // The legacy control directory remains reserved even in the unbound catalog.
    await checkMounts(
      resolved,
      home,
      join(storageRoot(home, env), "instances/other/otk"),
    );
    return resolved;
  });
}

export function validateMounts(config: DockerConfig): Promise<void> {
  return checkMounts(
    config,
    config.home,
    config.install ? dirname(config.data) : join(config.data, "otk"),
  );
}

type ProtectedPaths = Readonly<{
  instances?: string;
  statePath?: string;
  control?: string;
}>;

export function protectedContainerPaths(
  home: string,
  env: DockerEnvironment,
  statePath: string,
): ProtectedPaths {
  return { instances: join(storageRoot(home, env), "instances"), statePath };
}

async function canonicalIfPresent(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return path;
    throw error;
  }
}

/** Validate both the bind's destination and the host object Podman would open. */
export async function validateContainerPath(
  field: ContainerPathField,
  value: string,
  home: string,
  protectedPaths: ProtectedPaths = {},
): Promise<string> {
  const path = absolute(field, value, home);
  const real = await canonicalIfPresent(path);
  const realHome = await canonicalIfPresent(home);
  const protectedRoots = [
    [
      join(home, ".local/share/opencode"),
      "would replace part of the private home or database",
    ],
    [
      join(home, ".local/share/otk-targets"),
      "would replace the compute target broker directory",
    ],
    [join(home, ".otk-antigravity"), "would replace the private tool profile"],
    [protectedPaths.control, "would expose the instance control directory"],
    [protectedPaths.instances, "would expose OTK instance data"],
    [protectedPaths.statePath, "would expose OTK state"],
  ] as const;
  if (includesPath(path, home) || includesPath(real, realHome)) {
    throw new Error(
      `${field}: ${value} would replace part of the private home or database`,
    );
  }
  for (const [root, reason] of protectedRoots) {
    if (
      root && (
        includesPath(root, path) || includesPath(path, root) ||
        await canonicalOverlap(root, real)
      )
    ) throw new Error(`${field}: ${value} ${reason}`);
  }
  const stat = await Deno.stat(path).catch((error: unknown) => {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        `${field}: ${
          field === "readonly" ? "path" : "directory"
        } does not exist: ${path}`,
      );
    }
    throw error;
  });
  if (!stat.isDirectory && !(field === "readonly" && stat.isFile)) {
    throw new Error(
      `${field}: not a ${
        field === "readonly" ? "file or directory" : "directory"
      }: ${path}`,
    );
  }
  return path;
}

async function canonicalOverlap(root: string, real: string): Promise<boolean> {
  const resolved = await canonicalIfPresent(root);
  return includesPath(resolved, real) || includesPath(real, resolved);
}

export async function validateContainerPaths(
  config: ContainerTemplate,
  home: string,
  protectedPaths: ProtectedPaths,
): Promise<void> {
  const paths = new Set<string>();
  for (const field of containerPathFields) {
    for (const value of config[field]) {
      const path = await validateContainerPath(
        field,
        value,
        home,
        protectedPaths,
      );
      if (paths.has(path)) {
        throw new Error(`${field}: duplicate bind path ${path}`);
      }
      paths.add(path);
    }
  }
  const extraConfig = config.opencode_config &&
    absolute("opencode_config", config.opencode_config, home);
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

function checkMounts(
  config: ContainerTemplate,
  home: string,
  control: string,
): Promise<void> {
  return validateContainerPaths(config, home, { control });
}
