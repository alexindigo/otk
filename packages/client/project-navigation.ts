// SPDX-License-Identifier: LGPL-3.0-only
import type { RememberedOutcome } from "@otk/protocol";

export function rememberedProjectAction(outcome?: RememberedOutcome):
  | { kind: "select" }
  | { kind: "retain" }
  | { kind: "fallback"; notice?: string } {
  switch (outcome) {
    case "unproven":
    case "ownerUnavailable":
      return { kind: "retain" } as const;
    case "outOfProject":
      return {
        kind: "fallback",
        notice: "The remembered session is in another project",
      } as const;
    case "deleted":
      return {
        kind: "fallback",
        notice: "The remembered session was deleted",
      } as const;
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
export function projectHash(project: ProjectSelection): string {
  return `#project/${encodeURIComponent(project.sidecarId)}/${
    encodeURIComponent(project.directory)
  }`;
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
