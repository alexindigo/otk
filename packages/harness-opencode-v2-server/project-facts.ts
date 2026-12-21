// SPDX-License-Identifier: LGPL-3.0-only
import type {
  DirectoryCatalogValues,
  NativeDirectoryIdentityFact,
  NativeProjectFact,
} from "@otk/contract";

type CatalogValue<Key extends "project" | "repository"> = NonNullable<
  NonNullable<DirectoryCatalogValues[Key]>["value"]
>[number];

export type CatalogProject = CatalogValue<"project">;
export type CatalogRepository = CatalogValue<"repository">;
type ProjectPresentation = Pick<NativeProjectFact, "id" | "name" | "color">;

export interface ProjectMetadata {
  presentation: ProjectPresentation;
  updated: number;
  topology: string;
}

export type ProjectIdentityFact =
  & Omit<NativeDirectoryIdentityFact, "inventory">
  & {
    inventory?: readonly {
      directory: string;
      kind: "checkout" | "worktree" | "unknown";
    }[];
  };

export interface ProjectTopology {
  repoID: string;
  canonicalRoot: string;
  leafDirectory: string;
  parentDirectory?: string;
}

/** One exact native directory and its population before report conversion. */
export interface ProjectSeed {
  presentation?: ProjectPresentation;
  nativeProject?: Pick<ProjectMetadata, "updated" | "topology">;
  /** All native projects matching this directory in inventory, including multi-owner roots. */
  observedProjects?: readonly { id: string; topology: string }[];
  directory: string;
  identities?: readonly ProjectIdentityFact[];
  topology?: ProjectTopology | null;
  hasSessions?: boolean;
  sessionCount: number | null;
  lastActivity: number | null;
  authority: "current" | "stale" | "unknown";
}

/** Metadata changes are valid only with the native placement fingerprint. */
export function projectMetadata(
  project: Record<string, unknown>,
  presentation: (
    project: { id: string; name?: string; icon?: { color: string } },
  ) => ProjectPresentation,
): ProjectMetadata | undefined {
  const { id, name, icon, time, sandboxes, canonical } = project;
  const updated = time && typeof time === "object"
    ? Reflect.get(time, "updated")
    : undefined;
  const archived = time && typeof time === "object"
    ? Reflect.get(time, "archived")
    : undefined;
  const color = icon && typeof icon === "object"
    ? Reflect.get(icon, "color")
    : undefined;
  if (
    typeof id !== "string" || typeof canonical !== "string" ||
    typeof updated !== "number" || !Number.isFinite(updated) ||
    (archived !== undefined && typeof archived !== "number") ||
    (name !== undefined && typeof name !== "string") ||
    (color !== undefined && typeof color !== "string") ||
    !Array.isArray(sandboxes) ||
    sandboxes.some((item) => typeof item !== "string")
  ) return;
  return {
    presentation: presentation({
      id,
      name,
      icon: color ? { color } : undefined,
    }),
    updated,
    topology: JSON.stringify([canonical, archived, [...sandboxes].sort()]),
  };
}
