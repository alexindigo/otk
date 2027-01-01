// SPDX-License-Identifier: LGPL-3.0-only
import type { InboxProject } from "./inbox.ts";
import { projectGroup } from "./project-placement.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  projectLayoutKey as projectTreeKey,
  projectTopologyGroup,
} from "@otk/protocol";
export { projectTreeKey };

export interface ProjectBranch<T> {
  key: string;
  project: T;
  children: ProjectBranch<T>[];
}

interface ProjectSections<T> {
  active: ProjectBranch<T>[];
  inactive: ProjectBranch<T>[];
  inactiveCount: number;
  discovered: ProjectBranch<T>[];
  discoveredAttention: ProjectBranch<T>[];
  discoveredCount: number;
  archives: ReadonlyMap<string, readonly T[]>;
  archiveParents: ReadonlyMap<string, ProjectBranch<T>>;
  orphanArchives: T[];
}

/** An archive group with any non-quiet row (e.g. unseen finish) must stay
 * visible outside collapsed Inactive (Axiom 1). */
export function archiveHasAttention<
  T extends Pick<InboxProject, "status">,
>(rows: readonly T[]): boolean {
  return rows.some((row) => row.status !== "none");
}

/** Partition the published order once, using the same placement as row chrome. */
export function projectSections<T extends InboxProject & { sidecarId: string }>(
  projects: readonly T[],
): ProjectSections<T> {
  const groups: Record<
    Exclude<ReturnType<typeof projectGroup>, "archived">,
    T[]
  > = {
    active: [],
    discovered: [],
    inactive: [],
  };
  const archives = new Map<string, T[]>();
  for (const project of projects) {
    const section = projectGroup(project);
    if (section !== "archived") {
      groups[section].push(project);
      continue;
    }
    const key = projectRepositoryKey(project);
    let archive = archives.get(key);
    if (!archive) archives.set(key, archive = []);
    archive.push(project);
  }
  const active = projectTree(groups.active);
  const inactive = projectTree(groups.inactive);
  const archiveParents = new Map<string, ProjectBranch<T>>();
  for (const node of active) {
    const key = projectRepositoryKey(node.project);
    if (
      archiveParents.get(key)?.project.directory !==
        projectRepository(node.project)
    ) {
      archiveParents.set(key, node);
    }
  }
  const liveKeys = new Set(archiveParents.keys());
  for (const node of inactive) {
    const key = projectRepositoryKey(node.project);
    if (liveKeys.has(key)) continue;
    const rows = archives.get(key);
    if (rows && archiveHasAttention(rows)) continue;
    if (
      archiveParents.get(key)?.project.directory !==
        projectRepository(node.project)
    ) {
      archiveParents.set(key, node);
    }
  }
  return {
    active,
    inactive,
    inactiveCount: inactive.length,
    discovered: projectTree(groups.discovered),
    discoveredAttention: projectTree(
      groups.discovered.filter((p) => p.status !== "none"),
    ),
    discoveredCount: groups.discovered.length,
    archives,
    archiveParents,
    orphanArchives: Array.from(
      archives,
      ([key, rows]) => archiveParents.has(key) ? [] : rows.slice(-1),
    ).flat(),
  };
}

export interface ProgramSectionEntry<T> {
  key: string;
  sidecarId: string;
  id: string;
  name: string;
  nodes: ProjectBranch<T>[];
}

/** Keep only program sections with visible active projects, pending/newly
 * created in this tab, or currently being renamed. Empty sections (including
 * Other) stay hidden without mutating server state. */
export function visibleProgramSections<T>(
  sections: readonly ProgramSectionEntry<T>[],
  keep: {
    readonly created?: (section: ProgramSectionEntry<T>) => boolean;
    readonly renaming?: string;
  } = {},
): ProgramSectionEntry<T>[] {
  return sections.filter((section) =>
    section.nodes.length > 0 ||
    section.id.startsWith("pending:") ||
    !!keep.created?.(section) ||
    keep.renaming === section.key
  );
}

/** Step to the adjacent visible program on the same server, skipping hidden ones. */
export function visibleProgramNeighbor<
  T extends Pick<ProgramSectionEntry<unknown>, "sidecarId" | "id">,
>(
  visible: readonly T[],
  target: { sidecarId: string; id: string; delta: -1 | 1 },
  otherId: string,
): T | undefined {
  const peers = visible.filter((p) =>
    p.sidecarId === target.sidecarId && p.id !== otherId
  );
  const index = peers.findIndex((p) => p.id === target.id);
  return index === -1 ? undefined : peers[index + target.delta];
}

export function projectRepository(project: InboxProject): string {
  return project.topology?.canonicalRoot ?? project.directory;
}

export function projectRepositoryKey(
  project: InboxProject & { sidecarId: string },
): string {
  return JSON.stringify([project.sidecarId, projectRepository(project)]);
}

/** Live-region content for a committed move, never an optimistic order. */
interface ProjectOrderAnnouncement {
  text(): string;
  begin(): void;
  position(name: string, index: number, count: number, section?: string): void;
  assigned(name: string, program: string): void;
}

export function createProjectOrderAnnouncement(
  factory: StateFactory = createState,
): ProjectOrderAnnouncement {
  const store = factory({ text: "" });
  return {
    text: () => store.state.text,
    begin: () =>
      store.update((draft) => {
        draft.text = "";
      }),
    position(name: string, index: number, count: number, section?: string) {
      if (index < 0) return;
      store.update((draft) => {
        draft.text = `${name} moved to position ${index + 1} of ${count}${
          section ? ` in ${section}` : ""
        }`;
      });
    },
    assigned(name: string, program: string) {
      store.update((draft) => {
        draft.text = `${name} moved to ${program}`;
      });
    },
  };
}

/** Disclosure alone controls descendants; status belongs to the rollup owner. */
export function projectBranchPresentation<T>(
  node: ProjectBranch<T>,
  open: boolean,
  archiveCount: number,
): {
  children: ProjectBranch<T>[];
  archiveVisible: boolean;
  hasChildren: boolean;
  bodyVisible: boolean;
} {
  const children = open ? node.children : [];
  const archiveVisible = open && archiveCount > 0;
  return {
    children,
    archiveVisible,
    hasChildren: node.children.length > 0 || archiveCount > 0,
    bodyVisible: children.length > 0 || archiveVisible,
  };
}

/** Topology alone owns nesting. Missing/cyclic parents remain visible roots. */
export function projectTree<
  T extends InboxProject & { sidecarId?: string },
>(
  projects: readonly T[],
): ProjectBranch<T>[] {
  const nodes = new Map(projects.map((project) => [projectTreeKey(project), {
    key: projectTreeKey(project),
    project,
    children: [] as ProjectBranch<T>[],
  }]));
  const parentKey = (project: T) => {
    const directory = project.topology?.parentDirectory ??
      project.topology?.canonicalRoot;
    return directory && directory !== project.directory
      ? projectTreeKey({ sidecarId: project.sidecarId, directory })
      : undefined;
  };
  const roots: ProjectBranch<T>[] = [];
  for (const node of nodes.values()) {
    let key = parentKey(node.project);
    const candidate = key && nodes.get(key);
    const parent = candidate &&
        projectTopologyGroup(candidate.project.topology) ===
          projectTopologyGroup(node.project.topology) &&
        candidate.project.topology?.canonicalRoot ===
          node.project.topology?.canonicalRoot
      ? candidate
      : undefined;
    const visited = new Set([node.key]);
    while (key && !visited.has(key)) {
      visited.add(key);
      const ancestor = nodes.get(key);
      key = ancestor && parentKey(ancestor.project);
    }
    if (!parent || key) roots.push(node);
    else parent.children.push(node);
  }
  return roots;
}
