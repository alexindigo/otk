// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type CapabilityName,
  type CatalogAgent,
  type ContentSession,
  type DirectoryCatalog,
  type FileDiff,
  type LatestPrompt,
  type Message,
  type MessageCursor,
  type MessagePage,
  type ModelCatalog,
  type Part,
  type ProgramsFrame,
  type ProjectLocation,
  type ProjectOrderFrame,
  type ProjectRecord,
  projectSessionHierarchy,
  type ProjectSummary,
  type ReplyBoundary,
  type SessionStructure,
  type TaskDestination,
  type TaskRecord,
  type ToolCall,
  type TranscriptPosition,
  transcriptPosition,
} from "@otk/protocol";
import {
  browserStorage,
  hasBrowserDatabase,
  openBrowserDatabase,
  type StorageEnvironment,
  tryStorageOperation,
} from "./browser-storage.ts";
import { isSessionRecord, type SessionRecord } from "./session-facts.ts";

export const LOCAL_CACHE_DB = "otk.cache.v1";
export const MAX_CACHED_CATALOGS = 64;
export const MAX_CACHED_TRANSCRIPT_ITEMS = 50;
export const MAX_CACHED_TRANSCRIPT_SESSIONS = 128;
export const MAX_CACHED_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
/** One session's bodies stay whole up to this size; the largest shrink first. */
export const MAX_CACHED_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const TRANSCRIPT_SNAPSHOT_SCHEMA = 2;
const MAX_WARM_TRANSCRIPTS = { sessions: 32, bytes: 16 * 1024 * 1024 };
const MAX_CACHED_TOOL_TEXT_BYTES = 4096;
const MAX_CACHED_TOOL_BLOB_BYTES = 8192;
const PRINCIPAL_PREFIX = "otk.cache.principal.v1:";
type StoreName = "sidebar" | "transcripts";
/** One small record per session, outside every transcript limit. */
const SESSION = "session";
/** Minimal per-directory display catalog (models + agents) for frame-0 paint. */
const CATALOG = "catalog";
/** Size and age of each transcript, readable without its messages. */
const TRANSCRIPT_USE = "transcript-use";

/** Cache I/O scheduling only, never the visible project/tab order. Warm visited
 * projects by recent activity after foreground synchronization finishes. */
export function selectWarmProjectDirectories(
  roster: Pick<CachedRoster, "projects" | "summaries"> | undefined,
  loaded?: ReadonlySet<string>,
): string[] {
  if (!roster) return [];
  const summaries = roster.summaries ?? {};
  const visits = new Map(
    roster.projects.map((project) => [
      project.directory,
      project.lastVisit ?? -1,
    ]),
  );
  const dirs = new Set<string>([
    ...roster.projects.map((project) => project.directory),
    ...Object.keys(summaries),
  ]);
  return [...dirs]
    .filter((directory) => !loaded?.has(directory))
    .sort((a, b) => {
      const scoreA = Math.max(
        summaries[a]?.lastActivity ?? -1,
        visits.get(a) ?? -1,
      );
      const scoreB = Math.max(
        summaries[b]?.lastActivity ?? -1,
        visits.get(b) ?? -1,
      );
      if (scoreA !== scoreB) return scoreB - scoreA;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

export interface CachedServerCapabilities {
  capabilities: readonly CapabilityName[];
  defaultInstance?: string;
  instances?: Record<string, readonly CapabilityName[]>;
}

/** Resolve whether a cached server capability snapshot declares a capability
 * for a session (respecting multi-instance owner when known). */
export function cachedCapabilityDeclared(
  cached: CachedServerCapabilities | undefined,
  capability: CapabilityName,
  sessionID?: string,
  owner?: string,
): boolean {
  if (!cached) return false;
  if (cached.instances) {
    const keys = Object.keys(cached.instances);
    if (keys.length > 0) {
      if (sessionID && !owner && keys.length > 1) return false;
      const target = owner ?? cached.defaultInstance ?? keys[0];
      return cached.instances[target]?.includes(capability) ?? false;
    }
  }
  return cached.capabilities.includes(capability);
}

export interface CachedRoster {
  programs?: ProgramsFrame;
  projects: ProjectRecord[];
  summaries: Record<string, ProjectSummary>;
  projectOrder?: ProjectOrderFrame;
  projectLocations?: ProjectLocation[];
  serverCapabilities?: CachedServerCapabilities;
  attentionWatermark?: number;
  savedAt: number;
}
export interface CachedProject {
  directory: string;
  tasks: TaskRecord[];
  recentSessions: SessionStructure[];
  taskSessions?: Record<string, SessionStructure[]>;
  openedSessions?: Record<string, number | null>;
  sessionOwners?: Record<string, string>;
  taskVersion: number;
  tasksPageSize: number;
  tasksComplete: boolean;
  tasksCursor: string | null;
  lastActivity: number | null;
  sessionCount: number | null;
  scopesKey: string;
  recentLimit: number;
  savedAt: number;
}
export interface CachedProjectPreview {
  sessionID: string;
  destination: TaskDestination;
  /** Canonical directory key of the matched CachedProject (may differ from
   * `destination.directory` when a task or session lives in a worktree). */
  cachedDirectory?: string;
}

/** True when a CachedProject carries authoritative task inventory (not merely a
 * taskless placeholder written by recentSessions or openedSessions). */
export function hasCachedProjectTasks(
  cached: CachedProject | undefined,
): boolean {
  return Boolean(
    cached &&
      (cached.tasks.length > 0 || cached.tasksComplete ||
        cached.taskVersion >= 0),
  );
}

/** Strict placement gate for cached session previews: require complete ancestry
 * in both assigned-task and unassigned-legacy branches so unresolved helpers or
 * taskless placeholders are never misclassified as Discovered. */
export function isProvenCachedSessionPreview(
  preview: CachedProjectPreview | undefined,
  sessionID: string,
  hasTaskInventory: boolean,
): boolean {
  if (!preview || preview.sessionID !== sessionID) return false;
  const { hierarchy, task } = preview.destination;
  if (hierarchy.ancestry !== "complete") return false;
  if (hierarchy.membership?.kind === "assigned" && task !== undefined) {
    return true;
  }
  return hasTaskInventory && hierarchy.membership?.kind === "unassigned";
}

/** Pick the best cached session + TaskDestination preview for an instant project
 * switch from LocalCache or retained in-memory state before live navigation.default settles. */
export function selectCachedProjectPreview(
  cached: CachedProject | undefined,
  preferred?: string,
  extraTasks: readonly TaskRecord[] = [],
  extraSessions: readonly SessionStructure[] = [],
  extraOpened?: ReadonlySet<string>,
): CachedProjectPreview | undefined {
  if (!cached && !extraTasks.length && !extraSessions.length) return undefined;
  const directory = cached?.directory ?? extraTasks[0]?.directory ??
    extraSessions[0]?.directory;
  if (!directory) return undefined;
  const taskMap = new Map<string, TaskRecord>();
  for (const task of cached?.tasks ?? []) taskMap.set(task.id, task);
  for (const task of extraTasks) taskMap.set(task.id, task);
  const openTasks = [...taskMap.values()]
    .filter((task) => !task.closed)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const allSessions = new Map<string, SessionStructure>();
  for (const row of cached?.recentSessions ?? []) allSessions.set(row.id, row);
  if (cached?.taskSessions) {
    for (const list of Object.values(cached.taskSessions)) {
      for (const row of list) allSessions.set(row.id, row);
    }
  }
  for (const row of extraSessions) allSessions.set(row.id, row);
  const opened = new Set<string>([
    ...Object.keys(cached?.openedSessions ?? {}),
    ...(extraOpened ?? []),
  ]);
  const ownerTask = (sessionID: string): TaskRecord | undefined =>
    openTasks.find((task) =>
      task.sessions.includes(sessionID) || task.reopenSession === sessionID ||
      cached?.taskSessions?.[task.id]?.some((row) => row.id === sessionID)
    );
  const build = (
    sessionID: string,
    task?: TaskRecord,
  ): CachedProjectPreview | undefined => {
    const row = allSessions.get(sessionID);
    const targetDir = task?.directory ?? row?.directory ?? directory;
    const entries = [...allSessions.values()].map((s) => ({
      id: s.id,
      directory: s.directory,
      parentID: s.parentID,
    }));
    const seenEntries = new Set(entries.map((entry) => entry.id));
    // Seed missing open-task roots so helpers of cached task roots resolve
    // with complete ancestry even when the root itself is absent from recentSessions.
    for (const openTask of openTasks) {
      for (const rootSessionID of openTask.sessions) {
        if (!seenEntries.has(rootSessionID)) {
          seenEntries.add(rootSessionID);
          entries.push({
            id: rootSessionID,
            directory: openTask.directory,
            parentID: undefined,
          });
        }
      }
      if (openTask.reopenSession && !seenEntries.has(openTask.reopenSession)) {
        seenEntries.add(openTask.reopenSession);
        entries.push({
          id: openTask.reopenSession,
          directory: openTask.directory,
          parentID: undefined,
        });
      }
    }
    if (!seenEntries.has(sessionID)) {
      entries.push({
        id: sessionID,
        directory: targetDir,
        parentID: undefined,
      });
    }
    const hierarchy = projectSessionHierarchy(entries, openTasks).get(
      sessionID,
    );
    if (!hierarchy) return undefined;
    const resolvedTask = task ??
      (hierarchy.taskID
        ? openTasks.find((candidate) => candidate.id === hierarchy.taskID)
        : undefined);
    return {
      sessionID,
      destination: {
        directory: targetDir,
        hierarchy,
        ...(resolvedTask ? { task: resolvedTask } : {}),
      },
    };
  };

  if (preferred) {
    const task = ownerTask(preferred);
    if (task || allSessions.has(preferred)) return build(preferred, task);
  }
  // recentSessions is already ordered newest-first by sessions.list; keep that
  // order, then append any taskSessions roots sorted by timeCreated DESC.
  const orderedRoots: SessionStructure[] = [];
  const seenRoots = new Set<string>();
  for (const row of cached?.recentSessions ?? []) {
    if (!row.parentID && !seenRoots.has(row.id)) {
      seenRoots.add(row.id);
      orderedRoots.push(row);
    }
  }
  const extraRoots = [...allSessions.values()]
    .filter((row) => !row.parentID && !seenRoots.has(row.id))
    .sort((a, b) => b.timeCreated - a.timeCreated || b.id.localeCompare(a.id));
  orderedRoots.push(...extraRoots);
  if (opened.size > 0) {
    for (const row of orderedRoots) {
      if (!opened.has(row.id)) continue;
      const task = ownerTask(row.id);
      if (task) return build(row.id, task);
    }
    for (const task of openTasks) {
      const candidate = [task.reopenSession, ...task.sessions].find((id) =>
        id !== undefined && opened.has(id)
      );
      if (candidate) return build(candidate, task);
    }
  }
  for (const row of orderedRoots) {
    const task = ownerTask(row.id);
    if (task) return build(row.id, task);
  }
  for (const task of openTasks) {
    const sessionID = task.reopenSession ?? task.sessions[0];
    if (sessionID) return build(sessionID, task);
  }
  if (orderedRoots[0]) return build(orderedRoots[0].id);
  return undefined;
}

/** Look up a specific session across loaded CachedProject records for frame-0 restore preview. */
export function selectCachedSessionPreview(
  projects: Iterable<CachedProject>,
  sessionID: string,
  extraTasks: readonly TaskRecord[] = [],
  rootID?: string,
  sessionFact?: (id: string) => SessionRecord | undefined,
  resolveDirectory?: (directory: string) => string,
): CachedProjectPreview | undefined {
  const candidates = [...projects];
  const factRows: SessionStructure[] = [];
  let unresolvedParentID: string | undefined;
  if (sessionFact) {
    const visited = new Set<string>();
    let cur: string | undefined = sessionID;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const fact = sessionFact(cur);
      if (!fact) {
        if (cur !== sessionID) unresolvedParentID = cur;
        break;
      }
      factRows.push({
        id: fact.id,
        directory: fact.directory,
        ...(fact.parentID ? { parentID: fact.parentID } : {}),
        title: fact.title,
        timeCreated: fact.time?.created ?? 0,
      });
      cur = fact.parentID;
    }
  }
  const inferredRootID = rootID ?? unresolvedParentID ?? factRows.at(-1)?.id;
  const containsSession = (cached: CachedProject, id: string): boolean =>
    cached.recentSessions.some((row) => row.id === id) ||
    cached.tasks.some((task) =>
      task.sessions.includes(id) || task.reopenSession === id
    ) ||
    Object.values(cached.taskSessions ?? {}).some((rows) =>
      rows.some((row) => row.id === id)
    );
  const matchingTasks = (directory: string) =>
    extraTasks.filter((task) =>
      task.directory === directory ||
      (resolveDirectory?.(task.directory) ?? task.directory) === directory
    );
  const projectOwnsDirectory = (cached: CachedProject, dir: string): boolean =>
    dir === cached.directory ||
    (resolveDirectory?.(dir) ?? dir) === cached.directory ||
    cached.scopesKey.split("\0").includes(dir) ||
    cached.tasks.some((task) => task.directory === dir);
  const tryProject = (
    cached: CachedProject,
    extraSessions: readonly SessionStructure[],
  ): CachedProjectPreview | undefined => {
    const matched = matchingTasks(cached.directory);
    const preview = selectCachedProjectPreview(
      cached,
      sessionID,
      matched,
      extraSessions,
    );
    const hasInventory = hasCachedProjectTasks(cached) || matched.length > 0;
    if (!isProvenCachedSessionPreview(preview, sessionID, hasInventory)) {
      return undefined;
    }
    return { ...preview!, cachedDirectory: cached.directory };
  };
  for (const cached of candidates) {
    if (!containsSession(cached, sessionID)) continue;
    const proven = tryProject(cached, factRows);
    if (proven) return proven;
  }
  if (inferredRootID && inferredRootID !== sessionID) {
    for (const cached of candidates) {
      if (!containsSession(cached, inferredRootID)) continue;
      const extraSessions: SessionStructure[] = factRows.length ? factRows : [{
        id: sessionID,
        directory: cached.directory,
        parentID: inferredRootID,
        title: sessionID,
        timeCreated: 0,
      }];
      const proven = tryProject(cached, extraSessions);
      if (proven) return proven;
    }
  }
  if (factRows.length > 0) {
    const factDir = factRows[0].directory;
    for (const cached of candidates) {
      if (!projectOwnsDirectory(cached, factDir)) continue;
      const proven = tryProject(cached, factRows);
      if (proven) return proven;
    }
  }
  return undefined;
}

/** Merge a partial update onto an existing CachedProject without dropping sibling fields. */
export function patchCachedProject(
  directory: string,
  existing: CachedProject | undefined,
  patch: Partial<CachedProject>,
  fallbackScopesKey = directory,
): Omit<CachedProject, "savedAt"> {
  const sessionOwners = existing?.sessionOwners || patch.sessionOwners
    ? { ...existing?.sessionOwners, ...patch.sessionOwners }
    : undefined;
  return {
    directory,
    tasks: existing?.tasks ?? [],
    recentSessions: existing?.recentSessions ?? [],
    ...(existing?.taskSessions ? { taskSessions: existing.taskSessions } : {}),
    ...(existing?.openedSessions
      ? { openedSessions: existing.openedSessions }
      : {}),
    taskVersion: existing?.taskVersion ?? -1,
    tasksPageSize: existing?.tasksPageSize ?? 0,
    tasksComplete: existing?.tasksComplete ?? false,
    tasksCursor: existing?.tasksCursor ?? null,
    lastActivity: existing?.lastActivity ?? null,
    sessionCount: existing?.sessionCount ?? null,
    scopesKey: existing?.scopesKey ?? fallbackScopesKey,
    recentLimit: existing?.recentLimit ?? 0,
    ...patch,
    ...(sessionOwners ? { sessionOwners } : {}),
  };
}

/** Merge a completed default-scope sessions.list page into CachedProject.recentSessions. */
export function mergeCachedProjectSessions(
  existing: readonly SessionStructure[],
  targetDir: string,
  directory: string,
  incoming: readonly SessionStructure[],
  limit: number,
): SessionStructure[] {
  const fresh = incoming.slice(0, Math.max(0, limit));
  const seen = new Set(fresh.map((row) => row.id));
  const keptOther = existing.filter((row) =>
    row.directory !== directory && !seen.has(row.id)
  );
  return directory === targetDir
    ? [...fresh, ...keptOther]
    : [...keptOther, ...fresh];
}

/** What a saved transcript proves, so a reload can continue instead of rereading. */
export interface CachedTranscriptResume {
  position: TranscriptPosition;
  /** Oldest message proven at this position. Older ones only paint. */
  first: string;
  /** Cursor below `first`. Absent when unknown, null at the start of history. */
  older?: MessageCursor | null;
  boundaries: ReplyBoundary[];
}
/** Session facts shown around the messages, and the evidence to continue. */
export interface CachedTranscriptFacts {
  info?: ContentSession;
  questionTurns?: MessagePage["questionTurns"];
  latestPrompt?: LatestPrompt;
  /** Digest of each body held exactly as the server sent it. */
  digests?: Record<string, string>;
  resume?: CachedTranscriptResume;
}
export interface CachedTranscript extends CachedTranscriptFacts {
  /** Absent on entries from earlier builds: those paint but never resume. */
  schema?: typeof TRANSCRIPT_SNAPSHOT_SCHEMA;
  sessionID: string;
  items: Message[];
  bytes: number;
  viewedAt: number;
  savedAt?: number;
}
export interface TranscriptLruEntry {
  key: string;
  bytes: number;
  viewedAt: number;
}
export interface CachedDisplayCatalog {
  target: string;
  directory: string;
  models?: ModelCatalog;
  agents?: CatalogAgent[];
  savedAt: number;
}

/** Extract a minimal, proxy-free display catalog from ready models/agents. */
export function buildCachedDisplayCatalog(
  target: string,
  directory: string,
  catalog: DirectoryCatalog | undefined,
  now: number,
): CachedDisplayCatalog | undefined {
  if (!catalog || catalog.generation === "") return undefined;
  const models = catalog.values.models?.state === "ready"
    ? catalog.values.models.value
    : undefined;
  const agents = catalog.values.agents?.state === "ready"
    ? catalog.values.agents.value
    : undefined;
  if (models === undefined && agents === undefined) return undefined;
  return toPlainCacheValue<CachedDisplayCatalog>({
    target,
    directory,
    ...(models !== undefined ? { models } : {}),
    ...(agents !== undefined ? { agents } : {}),
    savedAt: now,
  });
}

/** Convert cached display models/agents into a non-authoritative digesting catalog. */
export function toRetainedDisplayCatalog(
  cached: CachedDisplayCatalog | undefined,
): DirectoryCatalog | undefined {
  if (!cached || (!cached.models && !cached.agents)) return undefined;
  const values: DirectoryCatalog["values"] = {};
  if (cached.models) {
    values.models = {
      state: "digesting",
      revision: 0,
      value: cached.models,
    };
  }
  if (cached.agents) {
    values.agents = {
      state: "digesting",
      revision: 0,
      value: cached.agents,
    };
  }
  return {
    directory: cached.directory,
    generation: "",
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values,
  };
}

function isCachedDisplayCatalog(value: unknown): value is CachedDisplayCatalog {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<CachedDisplayCatalog>;
  return typeof entry.target === "string" &&
    typeof entry.directory === "string" &&
    typeof entry.savedAt === "number" && Number.isFinite(entry.savedAt) &&
    (entry.models !== undefined || entry.agents !== undefined);
}

export interface LocalCacheStorage {
  get<T>(store: StoreName, key: readonly string[]): Promise<T | undefined>;
  put(store: StoreName, key: readonly string[], value: unknown): Promise<void>;
  /** All or none. False when the browser refused, for example for space. */
  putSessions?(
    serverOrigin: string,
    principal: string,
    records: readonly SessionRecord[],
  ): Promise<boolean>;
  listSessions?(serverOrigin: string, principal: string): Promise<unknown[]>;
  listCatalogs?(serverOrigin: string, principal: string): Promise<unknown[]>;
  del(store: StoreName, key: readonly string[]): Promise<void>;
  listTranscriptMeta(
    serverOrigin: string,
    principal: string,
  ): Promise<TranscriptLruEntry[]>;
  close?(): void;
}
export interface LocalCacheOptions {
  storage?: LocalCacheStorage;
  /** Omitted means the environment's local area; null means there is none. */
  principalStore?: Pick<Storage, "getItem" | "setItem"> | null;
  /** Where principal storage failures are reported; omitted means the page. */
  environment?: StorageEnvironment;
  now?: () => number;
  maxTranscriptSessions?: number;
  maxTranscriptBytes?: number;
  /** A stored transcript became available. Its session facts are usable now. */
  onTranscript?(entry: CachedTranscript): void;
}

export function estimateTranscriptBytes(items: readonly Message[]): number {
  return new TextEncoder().encode(JSON.stringify(items)).byteLength;
}

/** Evict oldest-viewed windows, keeping the newest even if it alone exceeds the byte limit. */
export function selectTranscriptEvictions(
  entries: readonly TranscriptLruEntry[],
  maxSessions = MAX_CACHED_TRANSCRIPT_SESSIONS,
  maxBytes = MAX_CACHED_TRANSCRIPT_BYTES,
): string[] {
  const ordered = [...entries].sort((a, b) =>
    a.viewedAt - b.viewedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
  let totalBytes = ordered.reduce((sum, e) => sum + e.bytes, 0);
  let count = ordered.length;
  const evicted: string[] = [];
  for (const entry of ordered) {
    if (
      (count <= maxSessions && totalBytes <= maxBytes) ||
      (maxSessions >= 1 && count <= 1)
    ) break;
    evicted.push(entry.key);
    count--;
    totalBytes -= entry.bytes;
  }
  return evicted;
}

/** Merge roster without pruning while any instance has historyPending: true. */
export function mergeUpsertOnlyRoster(
  existing: CachedRoster | undefined,
  incoming: CachedRoster,
): CachedRoster {
  if (!existing) return incoming;
  const projects = new Map(existing.projects.map((p) => [p.directory, p]));
  for (const p of incoming.projects) projects.set(p.directory, p);
  return {
    programs: incoming.programs ?? existing.programs,
    projects: [...projects.values()],
    summaries: { ...existing.summaries, ...incoming.summaries },
    projectOrder: incoming.projectOrder ?? existing.projectOrder,
    projectLocations: incoming.projectLocations ?? existing.projectLocations,
    serverCapabilities: incoming.serverCapabilities ??
      existing.serverCapabilities,
    attentionWatermark: incoming.attentionWatermark ??
      existing.attentionWatermark,
    savedAt: incoming.savedAt,
  };
}

/** Merge project metadata without pruning tasks/sessions while historyPending. */
export function mergeUpsertOnlyProject(
  existing: CachedProject | undefined,
  incoming: CachedProject,
): CachedProject {
  if (!existing) return incoming;
  const tasks = new Map(existing.tasks.map((t) => [t.id, t]));
  for (const t of incoming.tasks) tasks.set(t.id, t);
  const sessions = new Map(existing.recentSessions.map((s) => [s.id, s]));
  for (const s of incoming.recentSessions) sessions.set(s.id, s);
  const taskSessions = existing.taskSessions || incoming.taskSessions
    ? { ...existing.taskSessions, ...incoming.taskSessions }
    : undefined;
  const openedSessions = existing.openedSessions || incoming.openedSessions
    ? { ...existing.openedSessions, ...incoming.openedSessions }
    : undefined;
  const sessionOwners = existing.sessionOwners || incoming.sessionOwners
    ? { ...existing.sessionOwners, ...incoming.sessionOwners }
    : undefined;
  return {
    ...incoming,
    tasks: [...tasks.values()].sort((a, b) =>
      a.order - b.order || a.id.localeCompare(b.id)
    ),
    recentSessions: [...sessions.values()],
    ...(taskSessions ? { taskSessions } : {}),
    ...(openedSessions ? { openedSessions } : {}),
    ...(sessionOwners ? { sessionOwners } : {}),
  };
}

/** Strip reactive proxies (e.g. Solid stores) before IndexedDB/memory structured cloning. */
export function toPlainCacheValue<T>(value: T): T {
  return parseJson(JSON.stringify(value)) as T;
}

function truncateCacheToolText(text: string): string {
  if (text.length * 3 <= MAX_CACHED_TOOL_TEXT_BYTES) return text;
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(MAX_CACHED_TOOL_TEXT_BYTES);
  if (encoder.encodeInto(text, buffer).read === text.length) return text;
  const suffix = "...";
  const { read } = encoder.encodeInto(
    text,
    buffer.subarray(0, MAX_CACHED_TOOL_TEXT_BYTES - suffix.length),
  );
  return text.slice(0, read) + suffix;
}

function compactCacheFileDiff(
  file: FileDiff & { patch?: unknown; oldText?: unknown; newText?: unknown },
): FileDiff {
  const { patch: _patch, oldText: _oldText, newText: _newText, ...summary } =
    file;
  // The preview still uses the FileDiff shape, with no changed lines loaded.
  return { ...summary, hunks: [] };
}

function compactCacheToolCall(call: ToolCall): ToolCall {
  const preview: ToolCall & { outputItems?: unknown } = { ...call };
  delete preview.source;
  if (typeof preview.output === "string") {
    const output = truncateCacheToolText(preview.output);
    if (preview.tool === "external" && output !== preview.output) {
      preview.outputTruncated = true;
    }
    preview.output = output;
  }
  if ("input" in preview && typeof preview.input === "string") {
    preview.input = truncateCacheToolText(preview.input);
  }
  if (
    preview.outputContent !== undefined &&
    JSON.stringify(preview.outputContent).length > MAX_CACHED_TOOL_BLOB_BYTES
  ) delete preview.outputContent;
  if (
    preview.outputItems !== undefined &&
    JSON.stringify(preview.outputItems).length > MAX_CACHED_TOOL_BLOB_BYTES
  ) delete preview.outputItems;
  if (
    "files" in preview && Array.isArray(preview.files) &&
    JSON.stringify(preview.files).length > MAX_CACHED_TOOL_BLOB_BYTES
  ) preview.files = preview.files.map(compactCacheFileDiff);
  if ("content" in preview && typeof preview.content === "string") {
    preview.content = truncateCacheToolText(preview.content);
  }
  if (preview.children) {
    preview.children = preview.children.map(compactCacheToolCall);
  }
  return preview;
}

function compactCachePart(part: Part): Part {
  const preview = { ...part };
  if ("source" in preview) delete preview.source;
  if (preview.kind === "tool") {
    preview.call = compactCacheToolCall(preview.call);
  } else if (preview.kind === "file") {
    if ("dataBase64" in preview) delete preview.dataBase64;
    if (
      preview.url?.startsWith("data:") &&
      preview.url.length > MAX_CACHED_TOOL_BLOB_BYTES
    ) delete preview.url;
  }
  return preview;
}

/** Transient native inbox queue items are ephemeral live queue state, not
 * committed transcript history, and must never persist in LocalCache. */
export function isTransientInboxMessage(message: Message): boolean {
  return (message.role === "user" && !!message.inbox) ||
    message.source?.kind?.endsWith("/inbox") === true;
}

/** Strip transient native inbox queue items from cached transcript windows. */
export function stripTransientInboxMessages(
  items: readonly Message[],
): Message[] {
  return items.filter((message) => !isTransientInboxMessage(message));
}

/** Build a detached preview without storing large native payloads or tool results. */
export function compactTranscriptForCache(
  items: readonly Message[],
): Message[] {
  const preview = stripTransientInboxMessages(items).map((
    { source: _source, parts, ...message },
  ) => ({
    ...message,
    parts: parts.map(compactCachePart),
  }));
  return toPlainCacheValue(preview);
}

/** Keep bodies whole while they fit, then shorten the largest first. The
 * returned messages are detached from the live ones. */
export function fitTranscriptBodies(
  items: readonly Message[],
  maxBytes = MAX_CACHED_SNAPSHOT_BYTES,
): { items: Message[]; bytes: number; compacted: Set<string> } {
  const bodies = items.map((message) => JSON.stringify(message));
  const compacted = new Set<string>();
  let total = bodies.reduce((sum, body) => sum + body.length, 0);
  const largest = bodies.map((_, index) => index)
    .sort((a, b) => bodies[b].length - bodies[a].length);
  for (const index of largest) {
    if (total <= maxBytes) break;
    const [preview] = compactTranscriptForCache([items[index]]);
    total -= bodies[index].length;
    bodies[index] = JSON.stringify(preview);
    total += bodies[index].length;
    compacted.add(items[index].id);
  }
  const text = `[${bodies.join(",")}]`;
  return {
    items: parseJson<Message[]>(text),
    bytes: new TextEncoder().encode(text).byteLength,
    compacted,
  };
}

/** Build the stored entry. A shortened body cannot pass for the real one, so
 * it loses its digest and the entry loses its resume position. */
export function buildCachedTranscript(
  sessionID: string,
  messages: readonly Message[],
  facts: CachedTranscriptFacts,
  now: number,
): CachedTranscript {
  const durable = stripTransientInboxMessages(messages);
  const stripped = durable.length !== messages.length;
  const { items, bytes, compacted } = fitTranscriptBodies(
    durable.slice(-MAX_CACHED_TRANSCRIPT_ITEMS),
  );
  const kept = new Set(items.map(({ id }) => id));
  const { digests, resume, ...shown } = facts;
  const exact = Object.entries(digests ?? {}).filter(([id]) =>
    kept.has(id) && !compacted.has(id)
  );
  const saved = toPlainCacheValue<CachedTranscriptFacts>({
    ...shown,
    ...(exact.length ? { digests: Object.fromEntries(exact) } : {}),
    ...(resume && !stripped && !compacted.size && kept.has(resume.first)
      ? { resume }
      : {}),
  });
  return {
    ...saved,
    schema: TRANSCRIPT_SNAPSHOT_SCHEMA,
    sessionID,
    items,
    bytes: Object.keys(saved).length
      ? bytes + new TextEncoder().encode(JSON.stringify(saved)).byteLength
      : bytes,
    viewedAt: now,
    savedAt: now,
  };
}

function isCachedMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false;
  const { id, role, time, parts } = value as Partial<Message>;
  return typeof id === "string" && typeof role === "string" && !!time &&
    Array.isArray(parts);
}

function readCachedResume(
  value: unknown,
  items: readonly Message[],
): CachedTranscriptResume | undefined {
  if (!value || typeof value !== "object") return;
  const { position: raw, first, older, boundaries } = value as Partial<
    CachedTranscriptResume
  >;
  const position = transcriptPosition(raw);
  if (
    !position || !items.some(({ id }) => id === first) ||
    older !== undefined && older !== null && typeof older !== "string" ||
    !Array.isArray(boundaries)
  ) return;
  return {
    position,
    first: first!,
    ...(older === undefined ? {} : { older }),
    boundaries,
  };
}

/** Accept a stored entry of any version. Unknown versions only paint. */
export function readCachedTranscript(
  value: unknown,
  sessionID: string,
): CachedTranscript | undefined {
  if (!value || typeof value !== "object") return;
  const entry = value as Partial<CachedTranscript>;
  if (
    entry.sessionID !== sessionID || !Array.isArray(entry.items) ||
    !entry.items.every(isCachedMessage)
  ) return;
  const { bytes, viewedAt } = entry;
  const items = stripTransientInboxMessages(entry.items);
  const stripped = items.length !== entry.items.length;
  const painted: CachedTranscript = {
    sessionID,
    items,
    bytes: !stripped && Number.isFinite(bytes)
      ? bytes!
      : estimateTranscriptBytes(items),
    viewedAt: Number.isFinite(viewedAt) ? viewedAt! : 0,
  };
  if (entry.schema !== TRANSCRIPT_SNAPSHOT_SCHEMA) return painted;
  const kept = new Set(items.map(({ id }) => id));
  const digests = entry.digests
    ? (stripped
      ? Object.fromEntries(
        Object.entries(entry.digests).filter(([id]) => kept.has(id)),
      )
      : entry.digests)
    : undefined;
  const resume = stripped ? undefined : readCachedResume(entry.resume, items);
  const facts: CachedTranscriptFacts = {
    ...(entry.info?.id === sessionID ? { info: entry.info } : {}),
    ...(Array.isArray(entry.questionTurns)
      ? { questionTurns: entry.questionTurns }
      : {}),
    ...(typeof entry.latestPrompt?.id === "string"
      ? { latestPrompt: entry.latestPrompt }
      : {}),
    ...(digests && (!stripped || Object.keys(digests).length)
      ? { digests }
      : {}),
    ...(resume ? { resume } : {}),
  };
  return {
    ...painted,
    ...facts,
    schema: entry.schema,
    savedAt: entry.savedAt,
    ...(stripped && Object.keys(facts).length
      ? {
        bytes: painted.bytes +
          new TextEncoder().encode(JSON.stringify(facts)).byteLength,
      }
      : {}),
  };
}

function transcriptMeta(entry: CachedTranscript): TranscriptLruEntry {
  return { key: entry.sessionID, bytes: entry.bytes, viewedAt: entry.viewedAt };
}

/** Entries written before sizes were recorded separately count as oldest. */
export function joinTranscriptUse(
  sessionIDs: readonly string[],
  uses: readonly TranscriptLruEntry[],
): TranscriptLruEntry[] {
  const known = new Map(uses.map((use) => [use.key, use]));
  return sessionIDs.map((key) =>
    known.get(key) ?? { key, bytes: 0, viewedAt: 0 }
  );
}

/** Newest saved transcripts that fit a memory budget, newest first. */
export function selectWarmTranscripts(
  entries: readonly TranscriptLruEntry[],
  limits = MAX_WARM_TRANSCRIPTS,
): string[] {
  const chosen: string[] = [];
  let bytes = 0;
  for (const entry of [...entries].sort((a, b) => b.viewedAt - a.viewedAt)) {
    if (chosen.length >= limits.sessions) break;
    if (bytes + entry.bytes > limits.bytes) continue;
    bytes += entry.bytes;
    chosen.push(entry.key);
  }
  return chosen;
}

const noopStorage: LocalCacheStorage = {
  get: () => Promise.resolve(undefined),
  put: () => Promise.resolve(),
  del: () => Promise.resolve(),
  listTranscriptMeta: () => Promise.resolve([]),
};

export function createMemoryCacheStorage(): LocalCacheStorage {
  const stores: Record<StoreName, Map<string, unknown>> = {
    sidebar: new Map(),
    transcripts: new Map(),
  };
  return {
    get: <T>(s: StoreName, k: readonly string[]) =>
      Promise.resolve(
        structuredClone(stores[s].get(JSON.stringify(k))) as T | undefined,
      ),
    put: (s, k, v) => {
      stores[s].set(JSON.stringify(k), structuredClone(toPlainCacheValue(v)));
      return Promise.resolve();
    },
    del: (s, k) => {
      stores[s].delete(JSON.stringify(k));
      return Promise.resolve();
    },
    putSessions: (origin, principal, records) => {
      for (const record of records) {
        stores.sidebar.set(
          JSON.stringify([origin, principal, SESSION, record.id]),
          toPlainCacheValue(record),
        );
      }
      return Promise.resolve(true);
    },
    listSessions: (origin, principal) =>
      Promise.resolve(
        [...stores.sidebar].flatMap(([raw, value]) => {
          const [server, user, kind] = parseJson<string[]>(raw);
          return server === origin && user === principal && kind === SESSION
            ? [structuredClone(value)]
            : [];
        }),
      ),
    listCatalogs: (origin, principal) =>
      Promise.resolve(
        [...stores.sidebar].flatMap(([raw, value]) => {
          const [server, user, kind] = parseJson<string[]>(raw);
          return server === origin && user === principal && kind === CATALOG
            ? [structuredClone(value)]
            : [];
        }),
      ),
    listTranscriptMeta: (origin, principal) =>
      Promise.resolve(
        [...stores.transcripts].flatMap(([raw, value]) => {
          const [server, user] = parseJson<string[]>(raw);
          return server === origin && user === principal
            ? [transcriptMeta(value as CachedTranscript)]
            : [];
        }),
      ),
  };
}

function createIndexedDbStorage(): LocalCacheStorage {
  if (!hasBrowserDatabase()) return noopStorage;
  let opening: Promise<IDBDatabase> | undefined;
  const open = () =>
    opening ??= openBrowserDatabase(LOCAL_CACHE_DB, 1, (db) => {
      if (!db.objectStoreNames.contains("sidebar")) {
        db.createObjectStore("sidebar");
      }
      if (!db.objectStoreNames.contains("transcripts")) {
        const store = db.createObjectStore("transcripts");
        store.createIndex("byViewed", "viewedAt", { unique: false });
      }
    }).then((db) => {
      const retire = () => {
        opening = undefined;
        db.close();
      };
      db.onversionchange = db.onclose = retire;
      return db;
    }, (error) => {
      opening = undefined;
      throw error;
    });
  const tx = async <T>(
    names: StoreName | StoreName[],
    mode: IDBTransactionMode,
    work: (transaction: IDBTransaction, set: (v: T) => void) => void,
    fallback: T,
  ): Promise<T> => {
    try {
      const db = await open();
      return await new Promise<T>((resolve, reject) => {
        const t = db.transaction(names, mode);
        let value = fallback;
        t.oncomplete = () => resolve(value);
        t.onabort = () => reject(t.error ?? new Error("Local cache aborted"));
        work(t, (v) => value = v);
      });
    } catch {
      return fallback;
    }
  };
  const useKey = ([origin, principal, sessionID]: readonly string[]) => [
    origin,
    principal,
    TRANSCRIPT_USE,
    sessionID,
  ];
  const within = (prefix: string[]) =>
    IDBKeyRange.bound([...prefix, ""], [...prefix, "\uffff"]);
  return {
    get: <T>(s: StoreName, k: readonly string[]) =>
      tx<T | undefined>(s, "readonly", (t, set) => {
        const r = t.objectStore(s).get([...k]);
        r.onsuccess = () => set(r.result as T | undefined);
      }, undefined),
    put: (s, k, v) => {
      if (s === "sidebar") {
        const plain = toPlainCacheValue(v);
        return tx<void>(s, "readwrite", (t) => {
          t.objectStore(s).put(plain, [...k]);
        }, undefined);
      }
      return tx<void>([s, "sidebar"], "readwrite", (t) => {
        t.objectStore(s).put(v, [...k]);
        t.objectStore("sidebar").put(
          transcriptMeta(v as CachedTranscript),
          useKey(k),
        );
      }, undefined);
    },
    del: (s, k) =>
      tx<void>(s === "sidebar" ? s : [s, "sidebar"], "readwrite", (t) => {
        t.objectStore(s).delete([...k]);
        if (s === "transcripts") t.objectStore("sidebar").delete(useKey(k));
      }, undefined),
    putSessions: (origin, principal, records) => {
      const plain = toPlainCacheValue([...records]);
      return tx<boolean>("sidebar", "readwrite", (t, set) => {
        const store = t.objectStore("sidebar");
        for (const record of plain) {
          store.put(record, [origin, principal, SESSION, record.id]);
        }
        set(true);
      }, false);
    },
    listSessions: (origin, principal) =>
      tx<unknown[]>("sidebar", "readonly", (t, set) => {
        const records = t.objectStore("sidebar").getAll(
          within([origin, principal, SESSION]),
        );
        records.onsuccess = () => set(records.result);
      }, []),
    listCatalogs: (origin, principal) =>
      tx<unknown[]>("sidebar", "readonly", (t, set) => {
        const records = t.objectStore("sidebar").getAll(
          within([origin, principal, CATALOG]),
        );
        records.onsuccess = () => set(records.result);
      }, []),
    // Neither read touches a message body.
    listTranscriptMeta: (origin, principal) =>
      tx<TranscriptLruEntry[]>(
        ["transcripts", "sidebar"],
        "readonly",
        (t, set) => {
          const keys = t.objectStore("transcripts").getAllKeys(
            within([origin, principal]),
          );
          const uses = t.objectStore("sidebar").getAll(
            within([origin, principal, TRANSCRIPT_USE]),
          );
          // Requests of one transaction finish in the order they were made.
          uses.onsuccess = () =>
            set(joinTranscriptUse(
              keys.result.map((key) => (key as string[])[2]),
              uses.result as TranscriptLruEntry[],
            ));
        },
        [],
      ),
    close: () => {
      void opening?.then((db) => db.close()).catch(() => {});
      opening = undefined;
    },
  };
}

export class LocalCache {
  readonly #storage: LocalCacheStorage;
  readonly #principals: Pick<Storage, "getItem" | "setItem"> | null;
  readonly #environment: StorageEnvironment | undefined;
  readonly #now: () => number;
  readonly #maxSessions: number;
  readonly #maxBytes: number;
  readonly #onTranscript: LocalCacheOptions["onTranscript"];
  #principal: string | undefined;
  #historyPending = false;
  #roster: CachedRoster | undefined;
  #projects = new Map<string, CachedProject>();
  #projectReads = new Map<string, Promise<CachedProject | undefined>>();
  #projectWrites = new Map<string, Promise<void>>();
  #catalogs = new Map<string, CachedDisplayCatalog>();
  #transcripts = new Map<string, CachedTranscript>();
  #reads = new Map<string, Promise<CachedTranscript | undefined>>();

  constructor(readonly serverOrigin: string, options: LocalCacheOptions = {}) {
    this.#storage = options.storage ?? createIndexedDbStorage();
    this.#environment = options.environment;
    this.#principals = options.principalStore === undefined
      ? browserStorage("localStorage", this.#environment)
      : options.principalStore;
    this.#now = options.now ?? (() => Date.now());
    this.#onTranscript = options.onTranscript;
    this.#maxSessions = options.maxTranscriptSessions ??
      MAX_CACHED_TRANSCRIPT_SESSIONS;
    this.#maxBytes = options.maxTranscriptBytes ?? MAX_CACHED_TRANSCRIPT_BYTES;
    const saved = this.#principals &&
      tryStorageOperation(
        () => this.#principals!.getItem(`${PRINCIPAL_PREFIX}${serverOrigin}`),
        "localStorage",
        this.#environment,
      );
    this.#principal = saved || undefined;
  }

  get principal(): string | undefined {
    return this.#principal;
  }
  get historyPending(): boolean {
    return this.#historyPending;
  }
  get roster(): CachedRoster | undefined {
    return this.#roster;
  }
  project(directory: string): CachedProject | undefined {
    return this.#projects.get(directory);
  }
  loadedProjects(): CachedProject[] {
    return [...this.#projects.values()];
  }
  catalog(
    target: string,
    directory: string,
  ): CachedDisplayCatalog | undefined {
    const key = this.#catalogMapKey(target, directory);
    const hit = this.#catalogs.get(key);
    if (!hit) return undefined;
    this.#catalogs.delete(key);
    this.#catalogs.set(key, hit);
    return hit;
  }
  transcript(sessionID: string): CachedTranscript | undefined {
    const hit = this.#transcripts.get(sessionID);
    if (hit) hit.viewedAt = this.#now();
    return hit;
  }
  setHistoryPending(pending: boolean): void {
    this.#historyPending = pending;
  }

  /** Update active principal; returns true when namespace switched and memory cleared. */
  setPrincipal(next: string): boolean {
    const switched = this.#principal !== undefined && this.#principal !== next;
    if (switched) {
      this.#roster = undefined;
      this.#projects.clear();
      this.#projectReads = new Map();
      this.#projectWrites = new Map();
      this.#catalogs.clear();
      this.#transcripts = new Map();
      this.#reads = new Map();
    }
    this.#principal = next;
    if (this.#principals) {
      tryStorageOperation(
        () =>
          this.#principals!.setItem(
            `${PRINCIPAL_PREFIX}${this.serverOrigin}`,
            next,
          ),
        "localStorage",
        this.#environment,
      );
    }
    return switched;
  }

  async loadRoster(): Promise<CachedRoster | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const value = await this.#storage.get<CachedRoster>("sidebar", [
      this.serverOrigin,
      principal,
      "roster",
      "main",
    ]);
    if (this.#principal !== principal) return undefined;
    if (value) this.#roster = value;
    return value;
  }

  async saveRoster(
    roster: Omit<CachedRoster, "savedAt"> & { savedAt?: number },
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    const incoming: CachedRoster = {
      ...roster,
      savedAt: roster.savedAt ?? this.#now(),
    };
    const next = this.#historyPending
      ? mergeUpsertOnlyRoster(this.#roster, incoming)
      : incoming;
    this.#roster = next;
    await this.#storage.put(
      "sidebar",
      [this.serverOrigin, principal, "roster", "main"],
      next,
    );
  }

  async loadProject(directory: string): Promise<CachedProject | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const hit = this.#projects.get(directory);
    if (hit) return hit;
    const reads = this.#projectReads;
    let reading = reads.get(directory);
    if (!reading) {
      reading = this.#storage.get<CachedProject>("sidebar", [
        this.serverOrigin,
        principal,
        "project",
        directory,
      ]).then((value) => {
        if (
          this.#principal !== principal ||
          reads !== this.#projectReads ||
          reads.get(directory) !== reading
        ) {
          return undefined;
        }
        const current = this.#projects.get(directory);
        if (current) return current;
        if (value) this.#projects.set(directory, value);
        return value;
      }).finally(() => {
        if (reads.get(directory) === reading) reads.delete(directory);
      });
      reads.set(directory, reading);
    }
    return await reading;
  }

  async saveProject(
    project: Omit<CachedProject, "savedAt"> & { savedAt?: number },
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    const incoming: CachedProject = {
      ...project,
      savedAt: project.savedAt ?? this.#now(),
    };
    const next = this.#historyPending
      ? mergeUpsertOnlyProject(this.#projects.get(project.directory), incoming)
      : incoming;
    this.#projects.set(project.directory, next);
    await this.#storage.put(
      "sidebar",
      [this.serverOrigin, principal, "project", project.directory],
      next,
    );
  }

  /** Serialize per-directory read-modify-write mutations so concurrent writers
   * (tasks, recentSessions, taskSessions, openedSessions) never clobber sibling fields. */
  async updateProject(
    directory: string,
    mutate: (
      existing: CachedProject | undefined,
    ) => (Omit<CachedProject, "savedAt"> & { savedAt?: number }) | undefined,
  ): Promise<CachedProject | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const writes = this.#projectWrites;
    const previous = writes.get(directory) ?? Promise.resolve();
    let result: CachedProject | undefined;
    const task = previous.catch(() => {}).then(async () => {
      if (this.#principal !== principal || writes !== this.#projectWrites) {
        return;
      }
      const existing = this.#projects.get(directory) ??
        await this.loadProject(directory);
      if (this.#principal !== principal || writes !== this.#projectWrites) {
        return;
      }
      const next = mutate(existing);
      if (!next) return;
      await this.saveProject(next);
      if (this.#principal !== principal || writes !== this.#projectWrites) {
        return;
      }
      result = this.#projects.get(directory);
    });
    const tracked = task.then(() => {}, () => {});
    writes.set(directory, tracked);
    try {
      await task;
    } finally {
      if (writes.get(directory) === tracked) writes.delete(directory);
    }
    return result;
  }

  async deleteProject(directory: string): Promise<void> {
    const principal = this.#principal;
    if (!principal || this.#historyPending) return;
    const writes = this.#projectWrites;
    const previous = writes.get(directory) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (
        this.#principal !== principal ||
        writes !== this.#projectWrites ||
        this.#historyPending
      ) return;
      this.#projectReads.delete(directory);
      this.#projects.delete(directory);
      await this.#storage.del("sidebar", [
        this.serverOrigin,
        principal,
        "project",
        directory,
      ]);
      if (this.#principal === principal && writes === this.#projectWrites) {
        this.#projectReads.delete(directory);
        this.#projects.delete(directory);
      }
    });
    const tracked = task.then(() => {}, () => {});
    writes.set(directory, tracked);
    try {
      await task;
    } finally {
      if (writes.get(directory) === tracked) writes.delete(directory);
    }
  }

  #catalogMapKey(target: string, directory: string): string {
    return JSON.stringify([target, directory]);
  }

  #catalogStorageKey(
    principal: string,
    target: string,
    directory: string,
  ): string[] {
    return [this.serverOrigin, principal, CATALOG, target, directory];
  }

  #trimCatalogs(): CachedDisplayCatalog[] {
    const evicted: CachedDisplayCatalog[] = [];
    while (this.#catalogs.size > MAX_CACHED_CATALOGS) {
      const oldestKey = this.#catalogs.keys().next().value!;
      const oldest = this.#catalogs.get(oldestKey);
      this.#catalogs.delete(oldestKey);
      if (oldest) evicted.push(oldest);
    }
    return evicted;
  }

  async loadCatalog(
    target: string,
    directory: string,
  ): Promise<CachedDisplayCatalog | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const hit = this.catalog(target, directory);
    if (hit) return hit;
    const value = await this.#storage.get<unknown>(
      "sidebar",
      this.#catalogStorageKey(principal, target, directory),
    );
    if (this.#principal !== principal || !isCachedDisplayCatalog(value)) {
      return undefined;
    }
    const key = this.#catalogMapKey(target, directory);
    const existing = this.#catalogs.get(key);
    if (existing && existing.savedAt >= value.savedAt) return existing;
    this.#catalogs.delete(key);
    this.#catalogs.set(key, value);
    this.#trimCatalogs();
    return value;
  }

  async loadCatalogs(): Promise<CachedDisplayCatalog[]> {
    const principal = this.#principal;
    if (!principal || !this.#storage.listCatalogs) return [];
    const values = await this.#storage.listCatalogs(
      this.serverOrigin,
      principal,
    );
    if (this.#principal !== principal) return [];
    const valid = values.filter(isCachedDisplayCatalog)
      .sort((a, b) => a.savedAt - b.savedAt);
    for (const entry of valid) {
      const key = this.#catalogMapKey(entry.target, entry.directory);
      const existing = this.#catalogs.get(key);
      if (existing && existing.savedAt >= entry.savedAt) continue;
      this.#catalogs.delete(key);
      this.#catalogs.set(key, entry);
    }
    this.#trimCatalogs();
    return valid;
  }

  async saveCatalog(
    entry: Omit<CachedDisplayCatalog, "savedAt"> & { savedAt?: number },
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    if (entry.models === undefined && entry.agents === undefined) return;
    const key = this.#catalogMapKey(entry.target, entry.directory);
    const existing = this.#catalogs.get(key);
    const next = toPlainCacheValue<CachedDisplayCatalog>({
      target: entry.target,
      directory: entry.directory,
      ...(entry.models !== undefined
        ? { models: entry.models }
        : existing?.models !== undefined
        ? { models: existing.models }
        : {}),
      ...(entry.agents !== undefined
        ? { agents: entry.agents }
        : existing?.agents !== undefined
        ? { agents: existing.agents }
        : {}),
      savedAt: entry.savedAt ?? this.#now(),
    });
    this.#catalogs.delete(key);
    this.#catalogs.set(key, next);
    const evicted = this.#trimCatalogs();
    await this.#storage.put(
      "sidebar",
      this.#catalogStorageKey(principal, next.target, next.directory),
      next,
    );
    if (this.#principal !== principal || this.#historyPending) return;
    for (const victim of evicted) {
      await this.#storage.del(
        "sidebar",
        this.#catalogStorageKey(principal, victim.target, victim.directory),
      );
    }
  }

  #sessionKey(principal: string, sessionID: string): string[] {
    return [this.serverOrigin, principal, SESSION, sessionID];
  }

  async loadSession(sessionID: string): Promise<SessionRecord | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const value = await this.#storage.get<unknown>(
      "sidebar",
      this.#sessionKey(principal, sessionID),
    );
    return this.#principal === principal && isSessionRecord(value) &&
        value.id === sessionID
      ? value
      : undefined;
  }

  /** Every session this browser has seen. Bodies are never read for it. */
  async loadSessions(): Promise<SessionRecord[]> {
    const principal = this.#principal;
    if (!principal || !this.#storage.listSessions) return [];
    const values = await this.#storage.listSessions(
      this.serverOrigin,
      principal,
    );
    return this.#principal === principal ? values.filter(isSessionRecord) : [];
  }

  /** Session records have no limit and are never evicted. When the browser is
   * out of space, saved messages make room for them. */
  async saveSessions(records: readonly SessionRecord[]): Promise<void> {
    const principal = this.#principal;
    if (!principal || !records.length || !this.#storage.putSessions) return;
    const { serverOrigin } = this;
    if (await this.#storage.putSessions(serverOrigin, principal, records)) {
      return;
    }
    await this.#releaseTranscripts(principal);
    await this.#storage.putSessions(serverOrigin, principal, records);
  }

  /** Only for a session its server removed. */
  async deleteSession(sessionID: string): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    await this.#storage.del("sidebar", this.#sessionKey(principal, sessionID));
  }

  /** Give up the older half of the stored messages. */
  async #releaseTranscripts(principal: string): Promise<void> {
    const entries = await this.#storage.listTranscriptMeta(
      this.serverOrigin,
      principal,
    );
    const kept = Math.floor(entries.length / 2);
    for (const sessionID of selectTranscriptEvictions(entries, kept)) {
      await this.#storage.del("transcripts", [
        this.serverOrigin,
        principal,
        sessionID,
      ]);
    }
  }

  /** Join a running read. A live save, a deletion or a principal change made
   * meanwhile wins over the stored copy. */
  async loadTranscript(
    sessionID: string,
  ): Promise<CachedTranscript | undefined> {
    const principal = this.#principal;
    if (!principal) return undefined;
    const transcripts = this.#transcripts, reads = this.#reads;
    const hit = transcripts.get(sessionID);
    if (hit) return hit;
    let reading = reads.get(sessionID);
    if (!reading) {
      reading = this.#storage.get<unknown>("transcripts", [
        this.serverOrigin,
        principal,
        sessionID,
      ]).then(async (raw) => {
        if (reads !== this.#reads) return undefined;
        const current = transcripts.get(sessionID);
        if (current) return current;
        if (reads.get(sessionID) !== reading) return undefined;
        const rawItems =
          Array.isArray((raw as Partial<CachedTranscript>)?.items)
            ? (raw as Partial<CachedTranscript>).items!
            : undefined;
        const value = readCachedTranscript(raw, sessionID);
        if (value) {
          transcripts.set(sessionID, value);
          this.#trimTranscripts();
          this.#onTranscript?.(value);
          if (rawItems && value.items.length !== rawItems.length) {
            await this.#storage.put(
              "transcripts",
              [this.serverOrigin, principal, sessionID],
              value,
            );
          }
        }
        return value;
      }).finally(() => {
        if (reads.get(sessionID) === reading) reads.delete(sessionID);
      });
      reads.set(sessionID, reading);
    }
    return await reading;
  }

  /** Bring cached project metadata into memory one at a time once foreground
   * sync is idle, so switching to any visited project paints tasks and active
   * task sessions immediately without waiting on IndexedDB. */
  async warmProjects(
    directories: readonly string[],
    idle: () => boolean,
    onProject?: (project: CachedProject) => void,
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal || !idle()) return;
    for (const directory of directories) {
      if (this.#principal !== principal || !idle()) return;
      const existing = this.#projects.get(directory);
      if (existing) {
        onProject?.(existing);
        continue;
      }
      const loaded = await this.loadProject(directory);
      if (this.#principal !== principal) return;
      if (loaded) onProject?.(loaded);
    }
  }

  /** Bring recent transcripts into memory one at a time, so switching to one
   * paints at once. Stops when `idle` turns false; call again to continue. */
  async warmTranscripts(
    idle: () => boolean,
    limits = MAX_WARM_TRANSCRIPTS,
  ): Promise<void> {
    if (!this.#principal || !idle()) return;
    const transcripts = this.#transcripts;
    const entries = await this.#storage.listTranscriptMeta(
      this.serverOrigin,
      this.#principal,
    );
    for (const sessionID of selectWarmTranscripts(entries, limits)) {
      if (transcripts !== this.#transcripts || !idle()) return;
      await this.loadTranscript(sessionID);
    }
  }

  #trimTranscripts(): void {
    if (this.#historyPending) return;
    for (
      const victim of selectTranscriptEvictions(
        [...this.#transcripts.values()].map(transcriptMeta),
        this.#maxSessions,
        this.#maxBytes,
      )
    ) this.#transcripts.delete(victim);
  }

  async saveTranscript(
    sessionID: string,
    items: readonly Message[],
    facts: CachedTranscriptFacts = {},
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    const transcripts = this.#transcripts;
    const entry = buildCachedTranscript(sessionID, items, facts, this.#now());
    transcripts.set(sessionID, entry);
    this.#trimTranscripts();
    await this.#storage.put(
      "transcripts",
      [this.serverOrigin, principal, sessionID],
      entry,
    );
    if (this.#historyPending || transcripts !== this.#transcripts) return;
    const meta = await this.#storage.listTranscriptMeta(
      this.serverOrigin,
      principal,
    );
    if (this.#historyPending || transcripts !== this.#transcripts) return;
    for (
      const victim of selectTranscriptEvictions(
        meta,
        this.#maxSessions,
        this.#maxBytes,
      )
    ) {
      transcripts.delete(victim);
      await this.#storage.del("transcripts", [
        this.serverOrigin,
        principal,
        victim,
      ]);
    }
  }

  async deleteTranscript(sessionID: string): Promise<void> {
    this.#transcripts.delete(sessionID);
    this.#reads.delete(sessionID);
    if (!this.#principal || this.#historyPending) return;
    await this.#storage.del("transcripts", [
      this.serverOrigin,
      this.#principal,
      sessionID,
    ]);
  }

  close(): void {
    this.#projectReads = new Map();
    this.#projectWrites = new Map();
    this.#storage.close?.();
  }
}
