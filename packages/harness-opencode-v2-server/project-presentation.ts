// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeProjectFact, NativeProjectListResult } from "@otk/contract";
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

/** Only inventory publications can establish the placement witness for events. */
export class V2ProjectInventory {
  readonly #fingerprints = new Map<string, string>();

  observe(projects: readonly NativeProjectFact[], directory?: string): void {
    if (directory === undefined) this.clear();
    for (const { id, topology } of projects) {
      if (topology === undefined) this.#fingerprints.delete(id);
      else this.#fingerprints.set(id, topology);
    }
  }

  needsRefresh(update: ProjectMetadata | undefined): boolean {
    return update === undefined ||
      this.#fingerprints.get(update.presentation.id) !== update.topology;
  }

  clear(): void {
    this.#fingerprints.clear();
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
