// SPDX-License-Identifier: LGPL-3.0-only
import {
  type HierarchySession,
  indexHierarchyTasks,
  MAX_SESSION_LIST_SIZE,
  projectSessionHierarchy,
  sessionAncestors,
  type SessionHierarchyNode,
  type TaskRecord,
} from "@otk/protocol";
import type { SessionIdentity } from "@otk/harness";
import { ProjectIdentity } from "./project-identity.ts";

/** One hierarchy owner, independent of socket/project partitions.
 * Only demanded scalar identities and index publications enter this owner. */
export class SessionHierarchy {
  constructor(readonly instance: (id: string) => string = () => "") {}
  #entries = new Map<string, HierarchySession>();
  #bulkProjection?: ReadonlyMap<string, SessionHierarchyNode>;
  #tasks: () => readonly TaskRecord[] = () => [];
  #taskIndex?: ReadonlyMap<string, TaskRecord>;
  #mandatory: (id: string) => boolean = () => false;
  #pendingRoot?: (root: HierarchySession) => boolean;
  #identity = new ProjectIdentity();
  #identityRevision = -1;
  #admissions = new Set<Set<string>>();
  #revision = 0;
  get revision(): number {
    return this.#revision;
  }
  configure(
    identity: ProjectIdentity,
    tasks: () => readonly TaskRecord[],
    mandatory: (id: string) => boolean,
    pendingRoot?: (root: HierarchySession) => boolean,
  ): void {
    this.#identity = identity;
    this.#tasks = tasks;
    this.#mandatory = mandatory;
    this.#pendingRoot = pendingRoot;
    this.invalidate();
  }
  /** Task record changes and full resets retire both derived views. */
  invalidate(): void {
    this.#revision++;
    this.#taskIndex = undefined;
    this.#bulkProjection = undefined;
  }
  project(directory: string, repoID?: string, sessionID?: string): string {
    return this.#identity.leaf(
      directory,
      repoID,
      sessionID === undefined ? undefined : this.instance(sessionID),
    );
  }
  repository(directory: string): string {
    return this.#identity.topology(directory)?.canonicalRoot ?? directory;
  }
  entry(entry: HierarchySession): void {
    for (const admission of this.#admissions) admission.delete(entry.id);
    const before = this.#entries.get(entry.id);
    const projectID = entry.projectID ??
      (before?.directory === entry.directory ? before.projectID : undefined);
    if (
      before && before.parentID === entry.parentID &&
      before.directory === entry.directory && before.projectID === projectID &&
      (!entry.taskCreateMarker ||
        before.taskCreateMarker === entry.taskCreateMarker)
    ) return;
    this.#entries.set(entry.id, {
      id: entry.id,
      directory: entry.directory,
      parentID: entry.parentID,
      projectID,
      taskCreateMarker: entry.taskCreateMarker ?? before?.taskCreateMarker,
    });
    this.#revision++;
    this.#bulkProjection = undefined;
  }
  reset(entries: readonly HierarchySession[]): void {
    for (const admission of this.#admissions) admission.clear();
    this.#entries.clear();
    this.invalidate();
    for (const entry of entries) this.entry(entry);
  }
  remove(id: string): void {
    for (const admission of this.#admissions) admission.delete(id);
    if (this.#entries.delete(id)) this.#revision++;
    this.#bulkProjection = undefined;
  }
  ancestors(id: string): string[] {
    return sessionAncestors(id, (id) => this.#entries.get(id));
  }
  identity(id: string): HierarchySession | undefined {
    return this.#entries.get(id);
  }
  #project(entries: readonly HierarchySession[]) {
    return projectSessionHierarchy(
      entries,
      this.#taskIndex ??= indexHierarchyTasks(this.#tasks()),
      {
        project: (directory, repoID, id) => this.project(directory, repoID, id),
        pendingRoot: this.#pendingRoot,
      },
    );
  }
  node(id: string): SessionHierarchyNode | undefined {
    let entry = this.#entries.get(id);
    if (!entry) return;
    // Only admitted parent edges can affect this node's family or anchor.
    const entries: HierarchySession[] = [], seen = new Set<string>();
    while (entry && !seen.has(entry.id)) {
      entries.push(entry);
      seen.add(entry.id);
      entry = entry.parentID ? this.#entries.get(entry.parentID) : undefined;
    }
    const node = this.#project(entries).get(id);
    return node && { ...node, mandatory: this.#mandatory(id) };
  }
  members(taskID: string): string[] {
    if (this.#identityRevision !== this.#identity.revision) {
      this.#identityRevision = this.#identity.revision;
      this.#bulkProjection = undefined;
    }
    const nodes = this.#bulkProjection ??= this.#project([
      ...this.#entries.values(),
    ]);
    return [...nodes].flatMap(([id, node]) =>
      node.membership?.kind === "assigned" && node.membership.taskID === taskID
        ? [id]
        : []
    );
  }
  directory(id: string): string | undefined {
    return this.#entries.get(id)?.directory;
  }
  /** Bounded keyed ancestry acquisition; never a catalog or transcript scan. */
  async prepare(
    rows: readonly HierarchySession[],
    read: (
      ids: readonly string[],
      signal?: AbortSignal,
    ) => Promise<SessionIdentity[]>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const row of rows) this.entry(row);
    let frontier = rows.map((row) => row.id);
    const visited = new Set<string>();
    while (frontier.length) {
      signal?.throwIfAborted();
      const missing = new Set<string>(), next: string[] = [];
      for (const id of frontier) {
        if (visited.has(id)) continue;
        visited.add(id);
        const parent = this.#entries.get(id)?.parentID;
        if (!parent || visited.has(parent)) continue;
        if (this.#entries.has(parent)) next.push(parent);
        else missing.add(parent);
      }
      const ids = [...missing];
      for (let i = 0; i < ids.length; i += MAX_SESSION_LIST_SIZE) {
        const requested = ids.slice(i, i + MAX_SESSION_LIST_SIZE);
        const admission = new Set(requested);
        this.#admissions.add(admission);
        try {
          const found = await read(requested, signal);
          signal?.throwIfAborted();
          for (const row of found) {
            if (admission.has(row.id)) this.entry(row);
          }
          for (const id of requested) {
            if (this.#entries.has(id)) next.push(id);
          }
        } finally {
          this.#admissions.delete(admission);
        }
      }
      frontier = next;
    }
  }
}
