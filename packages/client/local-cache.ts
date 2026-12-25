// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type CapabilityName,
  type FileDiff,
  type Message,
  type Part,
  type ProgramsFrame,
  type ProjectLocation,
  type ProjectOrderFrame,
  type ProjectRecord,
  projectSessionHierarchy,
  type ProjectSummary,
  type SessionStructure,
  type TaskDestination,
  type TaskRecord,
  type ToolCall,
} from "@otk/protocol";
import {
  browserStorage,
  hasBrowserDatabase,
  openBrowserDatabase,
  type StorageEnvironment,
  tryStorageOperation,
} from "./browser-storage.ts";

export const LOCAL_CACHE_DB = "otk.cache.v1";
export const MAX_CACHED_TRANSCRIPT_ITEMS = 50;
export const MAX_CACHED_TRANSCRIPT_SESSIONS = 128;
export const MAX_CACHED_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_TOOL_TEXT_BYTES = 4096;
const MAX_CACHED_TOOL_BLOB_BYTES = 8192;
const PRINCIPAL_PREFIX = "otk.cache.principal.v1:";
type StoreName = "sidebar" | "transcripts";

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
}

/** Pick the best cached session + TaskDestination preview for an instant project
 * switch from LocalCache or retained in-memory state before live navigation.default settles. */
export function selectCachedProjectPreview(
  cached: CachedProject | undefined,
  preferred?: string,
  extraTasks: readonly TaskRecord[] = [],
  extraSessions: readonly SessionStructure[] = [],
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
    if (!allSessions.has(sessionID)) {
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
): CachedProjectPreview | undefined {
  const candidates = [...projects];
  const containsSession = (cached: CachedProject, id: string): boolean =>
    cached.recentSessions.some((row) => row.id === id) ||
    cached.tasks.some((task) =>
      task.sessions.includes(id) || task.reopenSession === id
    ) ||
    Object.values(cached.taskSessions ?? {}).some((rows) =>
      rows.some((row) => row.id === id)
    );
  const matchingTasks = (directory: string) =>
    extraTasks.filter((task) => task.directory === directory);
  for (const cached of candidates) {
    if (!containsSession(cached, sessionID)) continue;
    const preview = selectCachedProjectPreview(
      cached,
      sessionID,
      matchingTasks(cached.directory),
    );
    if (preview?.sessionID === sessionID) return preview;
  }
  if (rootID && rootID !== sessionID) {
    for (const cached of candidates) {
      if (!containsSession(cached, rootID)) continue;
      const synthetic: CachedProject = {
        ...cached,
        recentSessions: [
          ...cached.recentSessions,
          {
            id: sessionID,
            directory: cached.directory,
            parentID: rootID,
            title: sessionID,
            timeCreated: 0,
          },
        ],
      };
      const preview = selectCachedProjectPreview(
        synthetic,
        sessionID,
        matchingTasks(cached.directory),
      );
      if (preview?.sessionID === sessionID) return preview;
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

export interface CachedTranscript {
  sessionID: string;
  items: Message[];
  bytes: number;
  viewedAt: number;
}
export interface TranscriptLruEntry {
  key: string;
  bytes: number;
  viewedAt: number;
}
export interface LocalCacheStorage {
  get<T>(store: StoreName, key: readonly string[]): Promise<T | undefined>;
  put(store: StoreName, key: readonly string[], value: unknown): Promise<void>;
  del(store: StoreName, key: readonly string[]): Promise<void>;
  listTranscriptMeta(
    serverOrigin: string,
    principal: string,
  ): Promise<TranscriptLruEntry[]>;
  listTranscripts?(
    serverOrigin: string,
    principal: string,
  ): Promise<CachedTranscript[]>;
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

/** Build a detached preview without storing large native payloads or tool results. */
export function compactTranscriptForCache(
  items: readonly Message[],
): Message[] {
  const preview = items.map(({ source: _source, parts, ...message }) => ({
    ...message,
    parts: parts.map(compactCachePart),
  }));
  return toPlainCacheValue(preview);
}

function transcriptMeta(entry: CachedTranscript): TranscriptLruEntry {
  return { key: entry.sessionID, bytes: entry.bytes, viewedAt: entry.viewedAt };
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
  function list<V>(
    origin: string,
    principal: string,
    select: (entry: CachedTranscript) => V,
  ): Promise<V[]> {
    const out: V[] = [];
    for (const [raw, value] of stores.transcripts) {
      const [server, user] = parseJson(raw) as string[];
      if (server === origin && user === principal) {
        out.push(select(value as CachedTranscript));
      }
    }
    return Promise.resolve(out);
  }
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
    listTranscriptMeta: (origin, principal) =>
      list(origin, principal, transcriptMeta),
    listTranscripts: (origin, principal) =>
      list(origin, principal, (entry) => structuredClone(entry)),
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
    name: StoreName,
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore, set: (v: T) => void) => void,
    fallback: T,
  ): Promise<T> => {
    try {
      const db = await open();
      return await new Promise<T>((resolve, reject) => {
        const t = db.transaction(name, mode);
        let value = fallback;
        t.oncomplete = () => resolve(value);
        t.onabort = () => reject(t.error ?? new Error("Local cache aborted"));
        work(t.objectStore(name), (v) => value = v);
      });
    } catch {
      return fallback;
    }
  };
  function list<V>(
    origin: string,
    principal: string,
    select: (entry: CachedTranscript) => V,
  ): Promise<V[]> {
    return tx<V[]>("transcripts", "readonly", (st, set) => {
      const out: V[] = [];
      const range = IDBKeyRange.bound(
        [origin, principal, ""],
        [origin, principal, "\uffff"],
      );
      const request = st.openCursor(range);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return set(out);
        out.push(select(cursor.value as CachedTranscript));
        cursor.continue();
      };
    }, []);
  }
  return {
    get: <T>(s: StoreName, k: readonly string[]) =>
      tx<T | undefined>(s, "readonly", (st, set) => {
        const r = st.get([...k]);
        r.onsuccess = () => set(r.result as T | undefined);
      }, undefined),
    put: (s, k, v) => {
      const plain = toPlainCacheValue(v);
      return tx<void>(s, "readwrite", (st) => {
        st.put(plain, [...k]);
      }, undefined);
    },
    del: (s, k) =>
      tx<void>(s, "readwrite", (st) => {
        st.delete([...k]);
      }, undefined),
    listTranscriptMeta: (origin, principal) =>
      list(origin, principal, transcriptMeta),
    listTranscripts: (origin, principal) =>
      list(origin, principal, (entry) => entry),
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
  #principal: string | undefined;
  #historyPending = false;
  #roster: CachedRoster | undefined;
  #projects = new Map<string, CachedProject>();
  #transcripts = new Map<string, CachedTranscript>();

  constructor(readonly serverOrigin: string, options: LocalCacheOptions = {}) {
    this.#storage = options.storage ?? createIndexedDbStorage();
    this.#environment = options.environment;
    this.#principals = options.principalStore === undefined
      ? browserStorage("localStorage", this.#environment)
      : options.principalStore;
    this.#now = options.now ?? (() => Date.now());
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
      this.#transcripts = new Map();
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
    if (!this.#principal) return undefined;
    const value = await this.#storage.get<CachedRoster>("sidebar", [
      this.serverOrigin,
      this.#principal,
      "roster",
      "main",
    ]);
    if (value) this.#roster = value;
    return value;
  }

  async saveRoster(
    roster: Omit<CachedRoster, "savedAt"> & { savedAt?: number },
  ): Promise<void> {
    if (!this.#principal) return;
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
      [this.serverOrigin, this.#principal, "roster", "main"],
      next,
    );
  }

  async loadProject(directory: string): Promise<CachedProject | undefined> {
    if (!this.#principal) return undefined;
    const hit = this.#projects.get(directory);
    if (hit) return hit;
    const value = await this.#storage.get<CachedProject>("sidebar", [
      this.serverOrigin,
      this.#principal,
      "project",
      directory,
    ]);
    if (value) this.#projects.set(directory, value);
    return value;
  }

  async saveProject(
    project: Omit<CachedProject, "savedAt"> & { savedAt?: number },
  ): Promise<void> {
    if (!this.#principal) return;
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
      [this.serverOrigin, this.#principal, "project", project.directory],
      next,
    );
  }

  async deleteProject(directory: string): Promise<void> {
    if (!this.#principal || this.#historyPending) return;
    this.#projects.delete(directory);
    await this.#storage.del("sidebar", [
      this.serverOrigin,
      this.#principal,
      "project",
      directory,
    ]);
  }

  async loadTranscript(
    sessionID: string,
  ): Promise<CachedTranscript | undefined> {
    if (!this.#principal) return undefined;
    const transcripts = this.#transcripts;
    const hit = transcripts.get(sessionID);
    if (hit) return hit;
    const value = await this.#storage.get<CachedTranscript>("transcripts", [
      this.serverOrigin,
      this.#principal,
      sessionID,
    ]);
    if (transcripts !== this.#transcripts) return undefined;
    const current = transcripts.get(sessionID);
    if (current) return current;
    if (value) transcripts.set(sessionID, value);
    return value;
  }

  async preloadTranscripts(): Promise<number> {
    if (!this.#principal || !this.#storage.listTranscripts) return 0;
    const transcripts = this.#transcripts;
    const entries = await this.#storage.listTranscripts(
      this.serverOrigin,
      this.#principal,
    );
    if (transcripts !== this.#transcripts) return 0;
    const additions = entries.filter(({ sessionID }) =>
      !transcripts.has(sessionID)
    );
    const evicted = new Set(selectTranscriptEvictions(
      [...transcripts.values(), ...additions].map(transcriptMeta),
      this.#maxSessions,
      this.#maxBytes,
    ));
    for (const id of evicted) transcripts.delete(id);
    let loaded = 0;
    for (const entry of additions) {
      if (evicted.has(entry.sessionID)) continue;
      transcripts.set(entry.sessionID, entry);
      loaded++;
    }
    return loaded;
  }

  async saveTranscript(
    sessionID: string,
    items: readonly Message[],
  ): Promise<void> {
    const principal = this.#principal;
    if (!principal) return;
    const transcripts = this.#transcripts;
    const bounded = compactTranscriptForCache(
      items.slice(-MAX_CACHED_TRANSCRIPT_ITEMS),
    );
    const entry: CachedTranscript = {
      sessionID,
      items: bounded,
      bytes: estimateTranscriptBytes(bounded),
      viewedAt: this.#now(),
    };
    transcripts.set(sessionID, entry);
    if (!this.#historyPending) {
      const memMeta = [...transcripts.values()].map(transcriptMeta);
      for (
        const victim of selectTranscriptEvictions(
          memMeta,
          this.#maxSessions,
          this.#maxBytes,
        )
      ) {
        transcripts.delete(victim);
      }
    }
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
    if (!this.#principal || this.#historyPending) return;
    await this.#storage.del("transcripts", [
      this.serverOrigin,
      this.#principal,
      sessionID,
    ]);
  }

  close(): void {
    this.#storage.close?.();
  }
}
