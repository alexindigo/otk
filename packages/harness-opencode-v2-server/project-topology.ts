// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectTopology } from "@otk/protocol";
import type { ProjectIdentityFact } from "@otk/harness";

/** Native NULL is unrecorded; empty path is positive exact-checkout evidence. */
export function recordedCheckout(
  directory: string,
  subpath: string | null | undefined,
): string | undefined {
  if (subpath == null) return;
  if (subpath === "") return directory;
  if (
    subpath.startsWith("/") ||
    subpath.split("/").some((part) => !part || part === "." || part === "..")
  ) return;
  const suffix = "/" + subpath;
  return directory.endsWith(suffix)
    ? directory.slice(0, -suffix.length) || "/"
    : undefined;
}

export interface NativeProjectTopology {
  id: string;
  canonical: string;
  name?: string;
  icon?: { color?: string };
  /** Undefined means inventory failed, not a complete empty inventory. */
  worktrees?: readonly { directory: string; strategy?: string }[];
}

/** Native project identity bounds path matching; exact session scopes stay intact. */
export class V2ProjectTopology {
  readonly #projects = new Map<string, NativeProjectTopology>();
  readonly #inventories = new Map<
    string,
    readonly { directory: string; kind: "worktree" | "checkout" }[]
  >();
  constructor(projects: readonly NativeProjectTopology[]) {
    for (const project of projects) {
      this.#projects.set(project.id, project);
      if (project.worktrees) {
        this.#inventories.set(
          project.id,
          project.worktrees.map((row) => ({
            directory: row.directory,
            kind: row.strategy === "git" ? "worktree" : "checkout",
          })),
        );
      }
    }
  }
  facts(
    directory: string,
    projectID: string,
    source: string,
    subpath?: string | null,
  ): ProjectIdentityFact[] {
    const project = this.#projects.get(projectID);
    if (projectID === "global" || project?.canonical === "/") {
      // A positive unscoped native owner is not an omitted/retired Git owner.
      return [{ source, repoID: projectID, recordedRoot: null }];
    }
    return [{
      source,
      repoID: projectID,
      canonicalRoot: project?.canonical,
      recordedRoot: recordedCheckout(directory, subpath) ?? null,
      inventory: this.#inventories.get(projectID),
    }];
  }
  roots(): string[] {
    return [
      ...new Set(
        [...this.#projects.values()].flatMap((
          project,
        ) => [
          project.canonical,
          ...(project.worktrees ?? []).map((row) => row.directory),
        ]),
      ),
    ];
  }
  resolve(
    directory: string,
    projectID?: string,
  ): ProjectTopology | null | undefined {
    // A scope shared by several native projects has no single repo relationship.
    if (!projectID) return null;
    const project = this.#projects.get(projectID);
    if (!project) return null;
    if (!project.worktrees) return undefined;
    const roots = [
      project.canonical,
      ...project.worktrees.map((row) => row.directory),
    ];
    const leafDirectory = roots.filter((root) =>
      directory === root ||
      directory.startsWith(root.endsWith("/") ? root : root + "/")
    ).sort((a, b) => b.length - a.length)[0];
    if (!leafDirectory) return null;
    return {
      repoID: project.id,
      canonicalRoot: project.canonical,
      leafDirectory,
      ...(leafDirectory === project.canonical
        ? {}
        : { parentDirectory: project.canonical }),
    };
  }
  /** Only exact native inventory roots can establish an otherwise empty scope. */
  root(directory: string): ProjectTopology | null | undefined {
    const owners = [...this.#projects.values()].filter((project) =>
      project.canonical === directory ||
      project.worktrees?.some((row) => row.directory === directory)
    );
    return owners.length === 1 ? this.resolve(directory, owners[0].id) : null;
  }
}
