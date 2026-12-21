// SPDX-License-Identifier: LGPL-3.0-only
import type { RememberedOutcome } from "@otk/protocol";

export function rememberedProjectAction(outcome?: RememberedOutcome):
  | { kind: "select" }
  | { kind: "retain" }
  | { kind: "fallback" } {
  switch (outcome) {
    case "unproven":
    case "ownerUnavailable":
      return { kind: "retain" } as const;
    case "outOfProject":
    case "deleted":
    case "closed":
    case "notOpened":
      return { kind: "fallback" } as const;
    default:
      return { kind: "select" } as const;
  }
}

export interface ProjectSelection {
  sidecarId: string;
  directory: string;
}
export interface DraftRoute extends ProjectSelection {
  draftID: string;
}
export function projectHash(project: ProjectSelection): string {
  return `#project/${encodeURIComponent(project.sidecarId)}/${
    encodeURIComponent(project.directory)
  }`;
}
export function draftHash(project: ProjectSelection, draftID: string): string {
  return `${projectHash(project)}/new/${encodeURIComponent(draftID)}`;
}
export function draftRoute(hash: string): DraftRoute | undefined {
  const match = /^#project\/([^/]+)\/([^/]+)\/new\/([^/]+)$/.exec(hash);
  if (!match) return;
  try {
    const draftID = decodeURIComponent(match[3]);
    if (!draftID) return;
    return {
      sidecarId: decodeURIComponent(match[1]),
      directory: decodeURIComponent(match[2]),
      draftID,
    };
  } catch {
    return;
  }
}
export function projectRoute(hash: string): ProjectSelection | undefined {
  const match = /^#project\/([^/]+)\/([^/]+)(?:\/discovered)?$/.exec(hash);
  if (!match) return;
  try {
    return {
      sidecarId: decodeURIComponent(match[1]),
      directory: decodeURIComponent(match[2]),
    };
  } catch {
    return;
  }
}
export const discoveredPageHash = (project: ProjectSelection): string =>
  `${projectHash(project)}/discovered`;
export const isDiscoveredPage = (hash: string): boolean =>
  hash.endsWith("/discovered") && !!projectRoute(hash);
export function shellTitle(
  title: string | undefined,
  project: string | undefined,
): string {
  return [title, project, "OTK"].filter(Boolean).join(" — ");
}
