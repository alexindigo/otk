// SPDX-License-Identifier: LGPL-3.0-only
import {
  archiveEntityID,
  entityKey,
  type EntityState,
  type ProjectSummary,
  type SessionHierarchyNode,
  taskEntityID,
  type TaskRecord,
} from "@otk/protocol";
import { sessionKey } from "./index.ts";
import type { ReloadOwner } from "./reload.ts";

/** Persisted location hint for a session with an unsent draft so its project,
 * task, and program lamps survive browser reload before the project is leased. */
export interface DraftSessionLocation {
  directory: string;
  projectDirectory?: string;
  taskID?: string;
  taskDirectory?: string;
  rootID?: string;
  unassigned?: boolean;
}

/** Pending client-side draft creation intent (new session / new task tab). */
export interface PendingDraftLocation {
  readonly id: string;
  readonly sidecarId: string;
  readonly directory: string;
  readonly kind: "task" | "new-task" | "project";
  readonly taskID?: string;
  readonly phase:
    | "draft"
    | "creating"
    | "waiting"
    | "pending"
    | "failed"
    | "ready";
}

export interface DraftLocationStore extends ReloadOwner {
  get(key: string): DraftSessionLocation | undefined;
  set(key: string, location: DraftSessionLocation): void;
  rehome(fromKey: string, toKey: string): boolean;
  delete(key: string): boolean;
  prune(activeKeys: ReadonlySet<string>, prefix?: string): boolean;
}

function sameDraftLocation(
  a: DraftSessionLocation | undefined,
  b: DraftSessionLocation,
): boolean {
  return !!a &&
    a.directory === b.directory &&
    a.projectDirectory === b.projectDirectory &&
    a.taskID === b.taskID &&
    a.taskDirectory === b.taskDirectory &&
    a.rootID === b.rootID &&
    !!a.unassigned === !!b.unassigned;
}

function sanitizeDraftLocation(
  value: unknown,
): DraftSessionLocation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const raw = value as Record<string, unknown>;
  if (typeof raw.directory !== "string" || !raw.directory) return;
  return {
    directory: raw.directory,
    ...(typeof raw.projectDirectory === "string" && raw.projectDirectory
      ? { projectDirectory: raw.projectDirectory }
      : {}),
    ...(typeof raw.taskID === "string" && raw.taskID
      ? { taskID: raw.taskID }
      : {}),
    ...(typeof raw.taskDirectory === "string" && raw.taskDirectory
      ? { taskDirectory: raw.taskDirectory }
      : {}),
    ...(typeof raw.rootID === "string" && raw.rootID
      ? { rootID: raw.rootID }
      : {}),
    ...(raw.unassigned === true ? { unassigned: true } : {}),
  };
}

/** Reload-persisted map of `sidecarId/sessionID` -> last known draft location. */
export function createDraftLocationStore(options?: {
  activeKeys?: () => readonly string[];
  onRestore?: () => void;
}): DraftLocationStore {
  const entries = new Map<string, DraftSessionLocation>();
  return {
    get(key) {
      return entries.get(key);
    },
    set(key, location) {
      if (!key || !location.directory) return;
      const previous = entries.get(key);
      if (sameDraftLocation(previous, location)) return;
      entries.set(key, { ...location });
    },
    rehome(fromKey, toKey) {
      if (!fromKey || !toKey || fromKey === toKey) return false;
      const existing = entries.get(fromKey);
      if (!existing) return false;
      entries.delete(fromKey);
      entries.set(toKey, existing);
      return true;
    },
    delete(key) {
      return entries.delete(key);
    },
    prune(activeKeys, prefix = "") {
      let removed = false;
      for (const key of [...entries.keys()]) {
        if (prefix && !key.startsWith(prefix)) continue;
        if (!activeKeys.has(key)) {
          entries.delete(key);
          removed = true;
        }
      }
      return removed;
    },
    snapshot() {
      const active = options?.activeKeys
        ? new Set(options.activeKeys())
        : undefined;
      const result: [string, DraftSessionLocation][] = [];
      for (const [key, location] of entries) {
        if (active && !active.has(key)) continue;
        result.push([key, { ...location }]);
      }
      return result;
    },
    restore(value) {
      if (!Array.isArray(value)) return;
      for (const row of value) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const [key, raw] = row;
        if (typeof key !== "string" || !key) continue;
        const location = sanitizeDraftLocation(raw);
        if (location) entries.set(key, location);
      }
      options?.onRestore?.();
    },
  };
}

export interface DraftSessionMetadata {
  readonly directory?: string;
  readonly projectID?: string;
  readonly parentID?: string;
  readonly deleted?: unknown;
  readonly hierarchy?: SessionHierarchyNode;
}

export interface DraftSessionLocationInput {
  readonly sessionID: string;
  readonly pending?: PendingDraftLocation;
  readonly entry?: DraftSessionMetadata;
  readonly baseEntities?: Readonly<Record<string, EntityState>>;
  readonly tasks?: readonly TaskRecord[];
  readonly summaries?: Readonly<Record<string, ProjectSummary>>;
  readonly resolveDirectory: (directory: string, repoID?: string) => string;
  readonly projectProgram?: (directory: string) => string | undefined;
  readonly remembered?: DraftSessionLocation;
}

export interface ResolvedDraftSessionLocation {
  readonly keys: string[];
  readonly location?: DraftSessionLocation;
  readonly projectDirectory?: string;
  readonly sessionID: string;
  readonly pending?: PendingDraftLocation;
}

/** Resolve one unsent draft session to the deduplicated entity keys it affects. */
export function resolveDraftSessionLocation(
  input: DraftSessionLocationInput,
): ResolvedDraftSessionLocation | undefined {
  const {
    sessionID,
    pending,
    entry,
    baseEntities,
    tasks = [],
    summaries,
    resolveDirectory,
    projectProgram,
    remembered,
  } = input;

  if (pending) {
    if (pending.phase !== "draft") return undefined;
    const projectDirectory = resolveDirectory(pending.directory);
    const keySet = new Set<string>([entityKey("session", pending.id)]);
    if (pending.kind === "task" && pending.taskID) {
      keySet.add(entityKey("task", taskEntityID("task", pending.taskID)));
    } else if (pending.kind === "project") {
      keySet.add(
        entityKey("task", taskEntityID("discovered", pending.directory)),
      );
    }
    keySet.add(entityKey("checkout", pending.directory));
    keySet.add(entityKey("project", projectDirectory));
    const programID = projectProgram?.(projectDirectory);
    if (programID) keySet.add(entityKey("program", programID));
    const summary = summaries?.[projectDirectory];
    if (summary?.archived === true) {
      keySet.add(entityKey("archive", archiveEntityID(summary)));
    }
    keySet.add(entityKey("global", "global"));
    return {
      keys: [...keySet],
      projectDirectory,
      sessionID: pending.id,
      pending,
    };
  }

  if (entry?.deleted) return undefined;

  let taskID: string | undefined;
  let taskDirectory: string | undefined;
  let rootID: string | undefined = entry?.hierarchy?.rootID;
  let unassigned = false;
  let discoveredDir: string | undefined;
  let ownershipResolved = false;

  const membership = entry?.hierarchy?.membership;
  if (membership?.kind === "assigned") {
    taskID = membership.taskID;
    taskDirectory = membership.taskDirectory;
    rootID = membership.rootID;
    unassigned = false;
    ownershipResolved = true;
  } else if (membership?.kind === "unassigned") {
    unassigned = true;
    rootID = membership.rootID;
    discoveredDir = entry?.hierarchy?.rootDirectory ?? entry?.directory;
    ownershipResolved = true;
  } else if (entry?.hierarchy?.taskID) {
    taskID = entry.hierarchy.taskID;
    taskDirectory = entry.hierarchy.taskDirectory;
    rootID = entry.hierarchy.rootID;
    unassigned = false;
    ownershipResolved = true;
  }

  const baseEntity = baseEntities?.[entityKey("session", sessionID)];
  if (!ownershipResolved && baseEntity?.taskKey) {
    if (baseEntity.taskKey.startsWith("task:task/")) {
      taskID = baseEntity.taskKey.slice("task:task/".length);
      unassigned = false;
      ownershipResolved = true;
    } else if (baseEntity.taskKey.startsWith("task:discovered/")) {
      unassigned = true;
      discoveredDir = baseEntity.taskKey.slice("task:discovered/".length);
      ownershipResolved = true;
    }
  }

  const memberID = rootID ?? sessionID;
  if (!ownershipResolved) {
    const matchedTask = tasks.find((task) => task.sessions.includes(memberID));
    if (matchedTask) {
      taskID = matchedTask.id;
      taskDirectory = matchedTask.directory;
      unassigned = false;
      ownershipResolved = true;
    }
  }

  if (!ownershipResolved && baseEntities) {
    for (const entity of Object.values(baseEntities)) {
      if (
        entity.kind === "task" &&
        entity.id.startsWith("discovered/") &&
        entity.discovered?.roster?.some((item) => item.id === memberID)
      ) {
        unassigned = true;
        discoveredDir = entity.id.slice("discovered/".length);
        ownershipResolved = true;
        break;
      }
    }
  }

  if (taskID && !taskDirectory) {
    taskDirectory = tasks.find((task) => task.id === taskID)?.directory ??
      (remembered?.taskID === taskID ? remembered.taskDirectory : undefined);
  }

  if (!ownershipResolved && remembered) {
    taskID = remembered.taskID;
    taskDirectory = remembered.taskDirectory;
    rootID = rootID ?? remembered.rootID;
    unassigned = remembered.unassigned === true;
  }

  const rawDirectory = taskDirectory ??
    discoveredDir ??
    entry?.hierarchy?.rootDirectory ??
    entry?.directory ??
    remembered?.directory;
  const projectDirectory = rawDirectory
    ? resolveDirectory(rawDirectory, entry?.projectID)
    : remembered?.projectDirectory;

  const location: DraftSessionLocation | undefined = rawDirectory
    ? {
      directory: rawDirectory,
      ...(projectDirectory ? { projectDirectory } : {}),
      ...(taskID ? { taskID } : {}),
      ...(taskDirectory ? { taskDirectory } : {}),
      ...(rootID ? { rootID } : {}),
      ...(unassigned ? { unassigned: true } : {}),
    }
    : undefined;

  const keySet = new Set<string>([entityKey("session", sessionID)]);
  if (taskID) {
    keySet.add(entityKey("task", taskEntityID("task", taskID)));
  } else if (unassigned || rawDirectory) {
    const familyRoot = rootID ?? (!entry?.parentID ? sessionID : undefined);
    if (familyRoot) {
      keySet.add(entityKey("task", taskEntityID("session", familyRoot)));
    }
    const scopeDir = discoveredDir ??
      entry?.hierarchy?.rootDirectory ??
      entry?.directory ??
      projectDirectory;
    if (scopeDir) {
      keySet.add(entityKey("task", taskEntityID("discovered", scopeDir)));
    }
  }
  if (rawDirectory) keySet.add(entityKey("checkout", rawDirectory));
  if (projectDirectory) {
    keySet.add(entityKey("project", projectDirectory));
    const programID = projectProgram?.(projectDirectory);
    if (programID) keySet.add(entityKey("program", programID));
    const summary = summaries?.[projectDirectory];
    if (summary?.archived === true) {
      keySet.add(entityKey("archive", archiveEntityID(summary)));
    }
  }
  keySet.add(entityKey("global", "global"));

  return {
    keys: [...keySet],
    location,
    projectDirectory,
    sessionID,
  };
}

export interface UnsentDraftOverlayInput {
  readonly sidecarId: string;
  readonly unsentKeys: readonly string[];
  readonly entry: (sessionID: string) => DraftSessionMetadata | undefined;
  readonly baseEntities?: Readonly<Record<string, EntityState>>;
  readonly tasks?: readonly TaskRecord[];
  readonly summaries?: Readonly<Record<string, ProjectSummary>>;
  readonly resolveDirectory: (directory: string, repoID?: string) => string;
  readonly projectProgram?: (directory: string) => string | undefined;
  readonly location?: (key: string) => DraftSessionLocation | undefined;
  readonly rememberLocation?: (
    key: string,
    location: DraftSessionLocation,
  ) => void;
  readonly pendingDrafts?: readonly PendingDraftLocation[];
}

export interface UnsentDraftOverlay {
  readonly counts: ReadonlyMap<string, number>;
  readonly byProject: ReadonlyMap<string, readonly string[]>;
  readonly pendingByProject: ReadonlyMap<
    string,
    readonly PendingDraftLocation[]
  >;
}

export type DraftAttentionDestination =
  | { readonly kind: "session"; readonly sessionID: string }
  | { readonly kind: "pending-draft"; readonly draftID: string };

/** Pick the destination for a project's amber-lamp click when the server has
 * no urgent session. Prefers real native sessions with unsent drafts and tags
 * open client-side pending draft tabs separately so pending draft IDs never
 * enter native session navigation. */
export function resolveDraftAttentionDestination(
  draftSessions: readonly string[] | undefined,
  pendingDrafts?: readonly Pick<PendingDraftLocation, "id" | "phase">[],
  excludePendingIDs?: ReadonlySet<string>,
): DraftAttentionDestination | undefined {
  const pendingIDs = new Set<string>(excludePendingIDs);
  let firstPending: string | undefined;
  for (const item of pendingDrafts ?? []) {
    if (!item.id) continue;
    pendingIDs.add(item.id);
    if (!firstPending && item.phase === "draft") {
      firstPending = item.id;
    }
  }
  for (const sessionID of draftSessions ?? []) {
    if (sessionID && !pendingIDs.has(sessionID)) {
      return { kind: "session", sessionID };
    }
  }
  if (firstPending) {
    return { kind: "pending-draft", draftID: firstPending };
  }
  return undefined;
}

/** Aggregate per-entity unsent draft counts for one server. Counts only —
 * lamp state rollup belongs exclusively to `EntityStateStore`. */
export function computeUnsentDraftOverlay(
  input: UnsentDraftOverlayInput,
): UnsentDraftOverlay {
  const counts = new Map<string, number>();
  const byProject = new Map<string, string[]>();
  const pendingByProject = new Map<string, PendingDraftLocation[]>();
  const prefix = sessionKey(input.sidecarId, "");
  const pendingByID = new Map<string, PendingDraftLocation>();
  for (const item of input.pendingDrafts ?? []) {
    if (item.sidecarId === input.sidecarId) pendingByID.set(item.id, item);
  }
  const seenSessions = new Set<string>();
  for (const key of input.unsentKeys) {
    if (!key.startsWith(prefix)) continue;
    const sessionID = key.slice(prefix.length);
    if (!sessionID || seenSessions.has(sessionID)) continue;
    seenSessions.add(sessionID);
    const resolved = resolveDraftSessionLocation({
      sessionID,
      pending: pendingByID.get(sessionID),
      entry: input.entry(sessionID),
      baseEntities: input.baseEntities,
      tasks: input.tasks,
      summaries: input.summaries,
      resolveDirectory: input.resolveDirectory,
      projectProgram: input.projectProgram,
      remembered: input.location?.(key),
    });
    if (!resolved) continue;
    if (resolved.location) {
      input.rememberLocation?.(key, resolved.location);
    }
    for (const entity of resolved.keys) {
      counts.set(entity, (counts.get(entity) ?? 0) + 1);
    }
    if (resolved.projectDirectory) {
      if (resolved.pending) {
        let list = pendingByProject.get(resolved.projectDirectory);
        if (!list) {
          pendingByProject.set(resolved.projectDirectory, list = []);
        }
        list.push(resolved.pending);
      } else {
        let list = byProject.get(resolved.projectDirectory);
        if (!list) byProject.set(resolved.projectDirectory, list = []);
        list.push(resolved.sessionID);
      }
    }
  }
  return { counts, byProject, pendingByProject };
}

/** Return entity keys whose unsent draft count changed between two overlays. */
export function diffOverlayKeys(
  previous: ReadonlyMap<string, number> | undefined,
  next: ReadonlyMap<string, number>,
): string[] {
  const changed: string[] = [];
  if (previous) {
    for (const [key, count] of previous) {
      if (next.get(key) !== count) changed.push(key);
    }
  }
  for (const [key, count] of next) {
    if (previous?.get(key) !== count && (!previous || !previous.has(key))) {
      changed.push(key);
    }
  }
  return changed;
}
