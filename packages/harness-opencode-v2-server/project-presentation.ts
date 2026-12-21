// SPDX-License-Identifier: LGPL-3.0-only
import type {
  NativeDirectoryFact,
  NativeProjectFact,
  NativeProjectListResult,
} from "@otk/contract";
import type { V2Client } from "./client.ts";
import {
  type CatalogProject,
  type CatalogRepository,
  type ProjectMetadata,
  projectMetadata,
  type ProjectSeed,
} from "./project-facts.ts";

/** Native avatar variants resolved at the plugin boundary, not in shared UI. */
export const projectColors: Readonly<Record<string, string>> = {
  orange: "#ee7330",
  yellow: "#e7af36",
  cyan: "#0096b8",
  mint: "#0096b8",
  green: "#2eaf5a",
  lime: "#2eaf5a",
  red: "#d92e3c",
  pink: "#e4429e",
  blue: "#3250df",
  purple: "#623be2",
  gray: "#5c5c5c",
};
export interface NativeProject {
  id: string;
  canonical: string;
  name?: string;
  vcs?: string;
  icon?: { override?: string; url?: string; color?: string };
  commands?: { start?: string };
}
export function nativeProjectMetadata(
  project: Record<string, unknown>,
): ProjectMetadata | undefined {
  return projectMetadata(project, function presentation(value) {
    const { id, name, color } = projectPresentation({
      ...value,
      canonical: "/",
    });
    return { id, name, color };
  });
}

export function reportedProject(update: ProjectMetadata): NativeProjectFact {
  return {
    ...update.presentation,
    updated: update.updated,
    topology: update.topology,
  };
}

export function affectedProjectDirectories(
  raw: Record<string, unknown>,
  known: readonly string[] = [],
): string[] {
  const dirs = new Set<string>();
  for (const dir of known) {
    if (typeof dir === "string" && dir) dirs.add(dir);
  }
  const canonical = raw.canonical;
  if (typeof canonical === "string" && canonical) dirs.add(canonical);
  if (Array.isArray(raw.sandboxes)) {
    for (const sandbox of raw.sandboxes) {
      if (typeof sandbox === "string" && sandbox) dirs.add(sandbox);
    }
  }
  return [...dirs];
}

export function observedProjectFacts(
  seeds: readonly ProjectSeed[],
): NativeProjectFact[] {
  const observed = new Map<string, NativeProjectFact>();
  for (const seed of seeds) {
    for (const entry of seed.observedProjects ?? []) {
      const earlier = observed.get(entry.id);
      observed.set(entry.id, {
        id: entry.id,
        topology: entry.topology,
        directories: [...earlier?.directories ?? [], seed.directory],
      });
    }
  }
  return [...observed.values()];
}

/** Only inventory publications can establish the placement witness for events. */
export class V2ProjectInventory {
  readonly #fingerprints = new Map<string, string>();
  readonly #singleOwner = new Set<string>();
  readonly #directories = new Map<string, Set<string>>();

  observe(
    projects: readonly NativeProjectFact[],
    directory?: string,
    observed: readonly NativeProjectFact[] = [],
  ): void {
    if (directory === undefined) this.clear();
    const recordDirectories = (
      id: string,
      dirs: readonly string[] | undefined,
    ) => {
      if (!dirs?.length) return;
      let set = this.#directories.get(id);
      if (!set) this.#directories.set(id, set = new Set());
      for (const dir of dirs) set.add(dir);
    };
    for (const { id, topology, directories } of projects) {
      this.#singleOwner.add(id);
      if (topology === undefined) this.#fingerprints.delete(id);
      else this.#fingerprints.set(id, topology);
      recordDirectories(id, directories);
    }
    for (const { id, topology, directories } of observed) {
      if (topology !== undefined) this.#fingerprints.set(id, topology);
      recordDirectories(id, directories);
    }
  }

  hasSingleOwner(id: string): boolean {
    return this.#singleOwner.has(id);
  }

  directoriesFor(id: string): readonly string[] {
    return [...(this.#directories.get(id) ?? [])];
  }

  needsRefresh(update: ProjectMetadata | undefined): boolean {
    return update === undefined ||
      this.#fingerprints.get(update.presentation.id) !== update.topology;
  }

  clear(): void {
    this.#fingerprints.clear();
    this.#singleOwner.clear();
    this.#directories.clear();
  }
}

/** Preserve unknown populations independently of current project identity. */
export function reportedProjects(
  seeds: readonly ProjectSeed[],
): NativeProjectListResult {
  const projects = new Map<string, NativeProjectFact>();
  const directories: NativeProjectListResult["directories"] = [];
  for (const seed of seeds) {
    const owners = new Set(
      seed.identities?.map(function nativeID(fact) {
        return fact.repoID;
      }),
    );
    if (seed.presentation) {
      const id = seed.presentation.id;
      const earlier = projects.get(id);
      projects.set(id, {
        ...seed.presentation,
        ...seed.nativeProject,
        directories: [...earlier?.directories ?? [], seed.directory],
      });
      owners.add(id);
    }
    directories.push({
      directory: seed.directory,
      owners: [...owners],
      ...(seed.sessionCount === null || seed.authority !== "current"
        ? { sessions: 0, populationUnknown: true }
        : { sessions: seed.sessionCount }),
      updated: seed.lastActivity ?? undefined,
      identity: seed.identities?.map(function nativeIdentity(identity) {
        const { source, repoID, canonicalRoot, recordedRoot, inventory } =
          identity;
        return { source, repoID, canonicalRoot, recordedRoot, inventory };
      }),
    });
  }
  return { projects: [...projects.values()], directories };
}

type NativeDirectoryIdentity = NonNullable<
  NativeDirectoryFact["identity"]
>[number];
type NativeDirectoryInventory = NonNullable<
  NativeDirectoryIdentity["inventory"]
>;
type PackedDirectoryIdentity =
  & Omit<NativeDirectoryIdentity, "inventory">
  & { inventoryRef?: string };
type PackedDirectoryFact =
  & Omit<NativeDirectoryFact, "identity">
  & { identity?: PackedDirectoryIdentity[] };

export interface ProjectSeedsWirePayload {
  projects: NativeProjectFact[];
  directories: PackedDirectoryFact[];
  observed: NativeProjectFact[];
  inventories: Record<string, NativeDirectoryInventory>;
}

function sameDirectoryInventory(
  a: NativeDirectoryInventory,
  b: NativeDirectoryInventory,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].directory !== b[i].directory || a[i].kind !== b[i].kind) {
      return false;
    }
  }
  return true;
}

/** Deduplicate per-repo worktree inventories once on the worker wire payload so
 * a repo with hundreds of directories transmits its inventory once, not N times. */
export function packProjectSeedsPayload(
  result: NativeProjectListResult & { observed: NativeProjectFact[] },
): ProjectSeedsWirePayload {
  const inventories: Record<string, NativeDirectoryInventory> = {};
  const byRepo = new Map<
    string,
    { key: string; rows: NativeDirectoryInventory }[]
  >();
  const refFor = (repoID: string, rows: NativeDirectoryInventory): string => {
    let entries = byRepo.get(repoID);
    if (!entries) byRepo.set(repoID, entries = []);
    for (const entry of entries) {
      if (sameDirectoryInventory(entry.rows, rows)) return entry.key;
    }
    const key = entries.length === 0 ? repoID : `${repoID}#${entries.length}`;
    entries.push({ key, rows });
    inventories[key] = rows;
    return key;
  };
  const directories: PackedDirectoryFact[] = result.directories.map((dir) => ({
    ...dir,
    ...(dir.identity
      ? {
        identity: dir.identity.map((fact) => {
          const { inventory, ...rest } = fact;
          return inventory === undefined
            ? rest
            : { ...rest, inventoryRef: refFor(fact.repoID, inventory) };
        }),
      }
      : {}),
  }));
  return {
    projects: result.projects,
    directories,
    observed: result.observed,
    inventories,
  };
}

/** Re-attach one shared immutable inventory array per repo so downstream
 * normalization and ProjectIdentity keep O(1) pointer equality across all
 * directories of a repository. */
export function unpackProjectSeedsPayload(
  payload:
    | ProjectSeedsWirePayload
    | (NativeProjectListResult & { observed: NativeProjectFact[] }),
): NativeProjectListResult & { observed: NativeProjectFact[] } {
  if (!("inventories" in payload) || !payload.inventories) return payload;
  const shared = new Map<string, NativeDirectoryInventory>();
  for (const [key, rows] of Object.entries(payload.inventories)) {
    shared.set(
      key,
      Object.freeze(rows.map((row) => Object.freeze({ ...row }))),
    );
  }
  const directories: NativeDirectoryFact[] = payload.directories.map((dir) => ({
    ...dir,
    ...(dir.identity
      ? {
        identity: dir.identity.map((fact) => {
          const { inventoryRef, ...rest } = fact as PackedDirectoryIdentity & {
            inventory?: NativeDirectoryInventory;
          };
          if (inventoryRef !== undefined) {
            return { ...rest, inventory: shared.get(inventoryRef) };
          }
          return rest;
        }),
      }
      : {}),
  }));
  return {
    projects: payload.projects,
    directories,
    observed: payload.observed,
  };
}
export function projectPresentation(project: NativeProject): CatalogProject {
  const color = project.icon?.color;
  return {
    id: project.id,
    name: project.name,
    root: project.id === "global" || project.canonical === "/"
      ? undefined
      : project.canonical,
    icon: project.icon?.override || (color ? undefined : project.icon?.url),
    color: color
      ? projectColors[color] ??
        (/^#[a-f\d]{6}$/i.test(color) ? color : undefined)
      : undefined,
    repository: project.vcs ? "Local repository" : undefined,
  };
}
export async function readNativeProject(
  client: V2Client,
  directory: string,
  signal?: AbortSignal,
): Promise<NativeProject | undefined> {
  const location = await client.read(
    (api) => api.location.get({ location: { directory } }, { signal }),
    signal,
    "interactive",
  );
  const projects = await client.read(
    (api) => api.project.list({ archived: true }, { signal }),
    signal,
    "interactive",
  );
  return projects.find((project) => project.id === location.project.id);
}
export async function readProject(
  client: V2Client,
  directory: string,
  signal: AbortSignal,
): Promise<CatalogProject[]> {
  const project = await readNativeProject(client, directory, signal);
  if (!project) return [];
  const server = await client.read(
    (api) => api.server.info({ signal }),
    signal,
    "interactive",
  );
  return [{
    ...projectPresentation(project),
    ...(server.hostname ? { machine: server.hostname } : {}),
  }];
}
export async function readRepository(
  client: V2Client,
  directory: string,
  signal: AbortSignal,
): Promise<CatalogRepository[]> {
  const input = { location: { directory } };
  const info = await client.read(
    (api) => api.vcs.get(input, { signal }),
    signal,
    "interactive",
  );
  if (!info.data.provider) return [];
  const status = await client.read(
    (api) => api.vcs.status(input, { signal }),
    signal,
    "interactive",
  );
  const count = status.data.length;
  return [{
    branch: info.data.branch.current,
    changes: count
      ? `${count} changed ${count === 1 ? "file" : "files"}`
      : "No changes",
  }];
}
