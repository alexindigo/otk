// SPDX-License-Identifier: LGPL-3.0-only
import {
  DEFAULT_HYDRATION_SETTINGS,
  encodeTaskCursor,
  type HydrationSettings,
  type ProjectSummary,
  type SessionListPage,
  type SessionStructure,
  type TaskRecord,
} from "@otk/protocol";
import {
  type CachedProject,
  type LocalCache,
  patchCachedProject,
} from "./local-cache.ts";
import { isNonRetryableAuthFailure } from "./failures.ts";

export type HydrationStep =
  | { kind: "task-sessions"; directory: string; taskID: string }
  | { kind: "project-sessions"; directory: string; limit: number }
  | {
    kind: "project-tasks";
    directory: string;
    cursor?: string;
    limit: number;
  };

export interface HydrationPlanInput {
  currentDirectory?: string;
  summaries: Readonly<Record<string, ProjectSummary>>;
  tasks: readonly TaskRecord[];
  cached: (directory: string) => CachedProject | undefined;
  settings: HydrationSettings;
  historyPending?: boolean;
  hydratedTaskSessions?: ReadonlySet<string>;
  attemptedTaskSessions?: ReadonlyMap<string, string>;
  attemptedSessions?: ReadonlyMap<string, string>;
  attemptedTasks?: ReadonlyMap<string, string>;
  /** True after a non-retryable provider-auth failure paused session hydration. */
  sessionsAuthBlocked?: boolean;
  /** Task version whose complete list an inbox snapshot already delivered. */
  deliveredTaskVersion?: (directory: string) => number | undefined;
  inFlightKey?: string;
}

/** A project's complete task list, as delivered by an inbox snapshot. */
export interface DeliveredProjectTasks {
  directory: string;
  taskVersion: number;
  tasks: readonly TaskRecord[];
}

export interface HydrationRpc {
  taskSessions(
    taskID: string,
    signal: AbortSignal,
  ): Promise<SessionStructure[]>;
  projectSessions(
    directory: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<SessionListPage>;
  projectTasks(
    directory: string,
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<TaskRecord[]>;
}

export interface MetadataHydratorOptions {
  cache: LocalCache;
  rpc: HydrationRpc;
  settings?: HydrationSettings;
  historyPending?: boolean;
  onProjectTasks?(directory: string, tasks: readonly TaskRecord[]): void;
  onTaskSessions?(
    directory: string,
    taskID: string,
    sessions: readonly SessionStructure[],
  ): void;
  onProjectSessions?(
    directory: string,
    sessions: readonly SessionStructure[],
  ): void;
}

export function projectScopesKey(
  summary: Pick<ProjectSummary, "directory" | "scopes">,
): string {
  return (summary.scopes ?? [summary.directory]).join("\0");
}

export function isProjectTasksFresh(
  cached: CachedProject | undefined,
  summary: Pick<ProjectSummary, "taskVersion">,
  settings: Pick<HydrationSettings, "tasksPageSize">,
): boolean {
  return Boolean(
    cached && cached.tasksComplete &&
      cached.taskVersion === (summary.taskVersion ?? 0) &&
      cached.tasksPageSize === settings.tasksPageSize,
  );
}

/** Decide whether a snapshot-delivered task list should overwrite the local
 * cache entry, healing poisoned empty entries whenever real tasks arrive. */
export function shouldOverwriteDeliveredTasks(
  existing: CachedProject | undefined,
  entry: DeliveredProjectTasks,
  settings: Pick<HydrationSettings, "tasksPageSize">,
): boolean {
  if (!isProjectTasksFresh(existing, entry, settings)) return true;
  return existing!.tasks.length === 0 && entry.tasks.length > 0;
}

export function isProjectSessionsFresh(
  cached: CachedProject | undefined,
  summary: Pick<
    ProjectSummary,
    "directory" | "scopes" | "lastActivity" | "sessionCount"
  >,
  settings: Pick<HydrationSettings, "recentSessionsPerProject">,
): boolean {
  return Boolean(
    cached && summary.lastActivity !== null && summary.sessionCount !== null &&
      cached.lastActivity === summary.lastActivity &&
      cached.sessionCount === summary.sessionCount &&
      cached.scopesKey === projectScopesKey(summary) &&
      cached.recentLimit === settings.recentSessionsPerProject,
  );
}

/** Projects whose complete task list an inbox snapshot already carries: the
 * snapshot's view directory (all tasks in its scopes), and untouched projects
 * (`taskVersion === 0`) for which the snapshot delivered no task. */
export function deliveredProjectTasks(input: {
  summaries: Readonly<Record<string, ProjectSummary>>;
  tasks: readonly TaskRecord[];
  covered?: string;
}): DeliveredProjectTasks[] {
  return Object.values(input.summaries).flatMap((summary) => {
    const scopes = new Set(summary.scopes ?? [summary.directory]);
    const tasks = input.tasks.filter((task) => scopes.has(task.directory));
    if (summary.directory === input.covered) {
      return [{
        directory: summary.directory,
        taskVersion: summary.taskVersion ?? 0,
        tasks,
      }];
    }
    return summary.taskVersion === 0 && !tasks.length
      ? [{ directory: summary.directory, taskVersion: 0, tasks: [] }]
      : [];
  });
}

export function hydrationStepKey(step: HydrationStep): string {
  return step.kind === "task-sessions"
    ? `task-sessions:${step.taskID}`
    : step.kind === "project-sessions"
    ? `project-sessions:${step.directory}:${step.limit}`
    : `project-tasks:${step.directory}:${step.cursor ?? ""}:${step.limit}`;
}

export function sessionsHydrationStamp(
  summary: Pick<
    ProjectSummary,
    "directory" | "scopes" | "lastActivity" | "sessionCount"
  >,
  settings: Pick<HydrationSettings, "recentSessionsPerProject">,
  historyPending = false,
): string {
  if (historyPending) {
    return JSON.stringify([
      projectScopesKey(summary),
      settings.recentSessionsPerProject,
      "pending",
    ]);
  }
  return JSON.stringify([
    summary.lastActivity,
    summary.sessionCount,
    projectScopesKey(summary),
    settings.recentSessionsPerProject,
  ]);
}

export function tasksAttemptStamp(
  summary: Pick<ProjectSummary, "taskVersion">,
  settings: Pick<HydrationSettings, "tasksPageSize">,
  cursor: string | undefined,
): string {
  return JSON.stringify([
    summary.taskVersion ?? 0,
    settings.tasksPageSize,
    cursor ?? null,
  ]);
}

export function taskSessionsStamp(
  task: Pick<TaskRecord, "id" | "sessions">,
): string {
  return JSON.stringify([task.id, ...task.sessions]);
}

function projectsByActivity(
  summaries: Readonly<Record<string, ProjectSummary>>,
): ProjectSummary[] {
  return Object.values(summaries).sort((a, b) => {
    const la = a.lastActivity ?? -1;
    const lb = b.lastActivity ?? -1;
    if (la !== lb) return lb - la;
    return a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0;
  });
}

/** Hydration priority: current open tasks -> lightweight project task pages -> other recent sessions (lastActivity DESC). */
export function planNextHydrationStep(
  input: HydrationPlanInput,
): HydrationStep | null {
  const { currentDirectory, summaries, tasks, cached, settings } = input;
  const currentSummary = currentDirectory
    ? summaries[currentDirectory]
    : undefined;
  const currentScopes = currentDirectory
    ? new Set(currentSummary?.scopes ?? [currentDirectory])
    : undefined;

  // 1. Other open tasks in current project whose sessions have not been loaded.
  if (currentDirectory && currentScopes) {
    const projectCache = cached(currentDirectory);
    const openTasks = tasks
      .filter((t) =>
        !t.closed && t.sessions.length > 0 && currentScopes.has(t.directory)
      )
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    for (const task of openTasks) {
      const stamp = taskSessionsStamp(task);
      const attemptedStamp = input.attemptedTaskSessions?.get(task.id);
      if (
        input.hydratedTaskSessions?.has(task.id) ||
        attemptedStamp === stamp ||
        (attemptedStamp === undefined &&
          projectCache?.taskSessions?.[task.id] !== undefined)
      ) continue;
      const step: HydrationStep = {
        kind: "task-sessions",
        directory: currentDirectory,
        taskID: task.id,
      };
      if (hydrationStepKey(step) !== input.inFlightKey) return step;
    }
  }

  const ordered = projectsByActivity(summaries);
  const historyPending = input.historyPending ?? false;

  // 2. Lightweight project task pages (current project first, then other projects by lastActivity DESC).
  const taskOrder = currentSummary
    ? [
      currentSummary,
      ...ordered.filter((s) => s.directory !== currentDirectory),
    ]
    : ordered;
  for (const summary of taskOrder) {
    const entry = cached(summary.directory);
    if (isProjectTasksFresh(entry, summary, settings)) continue;
    if (
      input.deliveredTaskVersion?.(summary.directory) ===
        (summary.taskVersion ?? 0)
    ) continue;
    const sameVersion = entry &&
      entry.taskVersion === (summary.taskVersion ?? 0) &&
      entry.tasksPageSize === settings.tasksPageSize;
    const cursor = sameVersion ? (entry.tasksCursor ?? undefined) : undefined;
    if (
      input.attemptedTasks?.get(summary.directory) ===
        tasksAttemptStamp(summary, settings, cursor)
    ) continue;
    const step: HydrationStep = {
      kind: "project-tasks",
      directory: summary.directory,
      cursor,
      limit: settings.tasksPageSize,
    };
    if (hydrationStepKey(step) !== input.inFlightKey) return step;
  }

  // 3. Other projects' recent sessions by lastActivity DESC.
  if (!input.sessionsAuthBlocked) {
    for (const summary of ordered) {
      if (summary.directory === currentDirectory) continue;
      const entry = cached(summary.directory);
      if (isProjectSessionsFresh(entry, summary, settings)) continue;
      if (
        input.attemptedSessions?.get(summary.directory) ===
          sessionsHydrationStamp(summary, settings, historyPending)
      ) continue;
      const step: HydrationStep = {
        kind: "project-sessions",
        directory: summary.directory,
        limit: settings.recentSessionsPerProject,
      };
      if (hydrationStepKey(step) !== input.inFlightKey) return step;
    }
  }

  return null;
}

export class MetadataHydrator {
  readonly #cache: LocalCache;
  readonly #rpc: HydrationRpc;
  readonly #callbacks: Pick<
    MetadataHydratorOptions,
    "onProjectTasks" | "onTaskSessions" | "onProjectSessions"
  >;
  #settings: HydrationSettings;
  #historyPending: boolean;
  #currentDirectory: string | undefined;
  #summaries: Record<string, ProjectSummary> = {};
  #tasks: TaskRecord[] = [];
  #attemptedTaskSessions = new Map<string, string>();
  #attemptedSessions = new Map<string, string>();
  #attemptedTasks = new Map<string, string>();
  #authBlockedSessions = false;
  #recoveryGeneration = 0;
  #deliveredTasks = new Map<string, number>();
  #inFlight: { key: string; promise: Promise<void> } | undefined;
  #controller = new AbortController();
  #stopped = false;
  #loadedProjects = new Set<string>();

  constructor(options: MetadataHydratorOptions) {
    this.#cache = options.cache;
    this.#rpc = options.rpc;
    this.#settings = options.settings ?? DEFAULT_HYDRATION_SETTINGS;
    this.#historyPending = options.historyPending ?? false;
    this.#callbacks = {
      onProjectTasks: options.onProjectTasks,
      onTaskSessions: options.onTaskSessions,
      onProjectSessions: options.onProjectSessions,
    };
  }

  get inFlightKey(): string | undefined {
    return this.#inFlight?.key;
  }

  setSettings(settings: HydrationSettings): void {
    this.#settings = settings;
    this.#schedule();
  }

  setHistoryPending(pending: boolean): void {
    if (this.#historyPending === pending) return;
    this.#historyPending = pending;
    this.#schedule();
  }

  setCurrentDirectory(directory: string | undefined): void {
    if (this.#currentDirectory === directory) return;
    this.#currentDirectory = directory;
    this.#schedule();
  }

  sync(state: {
    summaries?: Readonly<Record<string, ProjectSummary>>;
    tasks?: readonly TaskRecord[];
    currentDirectory?: string;
    historyPending?: boolean;
  }): void {
    if (state.summaries) this.#summaries = { ...state.summaries };
    if (state.tasks) this.#tasks = [...state.tasks];
    if ("currentDirectory" in state) {
      this.#currentDirectory = state.currentDirectory;
    }
    if (state.historyPending !== undefined) {
      this.#historyPending = state.historyPending;
    }
    this.#schedule();
  }

  reset(): void {
    this.#recoveryGeneration++;
    this.#attemptedTaskSessions.clear();
    this.#attemptedSessions.clear();
    this.#attemptedTasks.clear();
    this.#authBlockedSessions = false;
    this.#deliveredTasks.clear();
    this.#loadedProjects.clear();
  }

  clearAuthBlock(): void {
    this.#recoveryGeneration++;
    if (!this.#authBlockedSessions) return;
    this.#authBlockedSessions = false;
    this.#attemptedSessions.clear();
    this.#schedule();
  }

  /** Record task lists an inbox snapshot delivered, so no `tasks.list`
   * re-reads them, and keep them in the local cache for the next load. */
  deliver(
    summaries: Readonly<Record<string, ProjectSummary>>,
    delivered: readonly DeliveredProjectTasks[],
  ): void {
    if (this.#stopped) return;
    for (const entry of delivered) {
      this.#deliveredTasks.set(entry.directory, entry.taskVersion);
      const summary = summaries[entry.directory];
      if (summary) void this.#saveDelivered(summary, entry);
    }
  }

  async #saveDelivered(
    summary: ProjectSummary,
    entry: DeliveredProjectTasks,
  ): Promise<void> {
    try {
      const existing = await this.#ensureLoaded(entry.directory);
      if (
        this.#stopped ||
        this.#deliveredTasks.get(entry.directory) !== entry.taskVersion ||
        !shouldOverwriteDeliveredTasks(existing, entry, this.#settings)
      ) return;
      await this.#savePatch(entry.directory, summary, existing, {
        tasks: [...entry.tasks].sort((a, b) =>
          a.order - b.order || a.id.localeCompare(b.id)
        ),
        taskVersion: entry.taskVersion,
        tasksPageSize: this.#settings.tasksPageSize,
        tasksComplete: true,
        tasksCursor: null,
      });
    } catch {
      // The cache is an optimization; the delivered snapshot stays live.
    }
  }

  /** Wait until no background hydration step is in flight (useful in tests). */
  async drain(): Promise<void> {
    while (this.#inFlight) await this.#inFlight.promise;
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#controller.abort();
  }

  #schedule(): void {
    if (this.#stopped || this.#inFlight) return;
    const step = this.#nextStep();
    if (!step) return;
    const key = hydrationStepKey(step);
    const promise = this.#run(step).finally(() => {
      if (this.#inFlight?.key === key) this.#inFlight = undefined;
      if (!this.#stopped) this.#schedule();
    });
    this.#inFlight = { key, promise };
  }

  #nextStep(): HydrationStep | null {
    return planNextHydrationStep({
      currentDirectory: this.#currentDirectory,
      summaries: this.#summaries,
      tasks: this.#tasks,
      cached: (dir) => this.#cache.project(dir),
      settings: this.#settings,
      historyPending: this.#historyPending,
      attemptedTaskSessions: this.#attemptedTaskSessions,
      attemptedSessions: this.#attemptedSessions,
      attemptedTasks: this.#attemptedTasks,
      sessionsAuthBlocked: this.#authBlockedSessions,
      deliveredTaskVersion: (dir) => this.#deliveredTasks.get(dir),
      inFlightKey: this.#inFlight?.key,
    });
  }

  async #ensureLoaded(directory: string): Promise<CachedProject | undefined> {
    if (!this.#loadedProjects.has(directory)) {
      this.#loadedProjects.add(directory);
      return await this.#cache.loadProject(directory);
    }
    return this.#cache.project(directory);
  }

  async #run(step: HydrationStep): Promise<void> {
    const signal = this.#controller.signal;
    if (signal.aborted) return;
    let recoveryGeneration: number | undefined;
    try {
      const existing = await this.#ensureLoaded(step.directory);
      const summary = this.#summaries[step.directory];
      if (!summary || signal.aborted) return;

      if (step.kind === "task-sessions") {
        const task = this.#tasks.find((t) => t.id === step.taskID);
        if (!task) return;
        const stamp = taskSessionsStamp(task);
        const attemptedStamp = this.#attemptedTaskSessions.get(step.taskID);
        if (attemptedStamp === stamp) return;
        if (
          attemptedStamp === undefined &&
          existing?.taskSessions?.[step.taskID] !== undefined
        ) {
          this.#attemptedTaskSessions.set(step.taskID, stamp);
          return;
        }
        this.#attemptedTaskSessions.set(step.taskID, stamp);
        const sessions = await this.#rpc.taskSessions(step.taskID, signal);
        if (signal.aborted) return;
        await this.#savePatch(step.directory, summary, existing, {
          taskSessions: {
            ...existing?.taskSessions,
            [step.taskID]: sessions,
          },
        });
        this.#callbacks.onTaskSessions?.(step.directory, step.taskID, sessions);
      } else if (step.kind === "project-sessions") {
        if (isProjectSessionsFresh(existing, summary, this.#settings)) return;
        const stamp = sessionsHydrationStamp(
          summary,
          this.#settings,
          this.#historyPending,
        );
        this.#attemptedSessions.set(step.directory, stamp);
        recoveryGeneration = this.#recoveryGeneration;
        const page = await this.#rpc.projectSessions(
          step.directory,
          step.limit,
          signal,
        );
        if (signal.aborted) return;
        if (page.incomplete === "provider-auth") {
          this.#blockSessionsUntilRecovery(step.directory, recoveryGeneration);
          return;
        }
        await this.#savePatch(step.directory, summary, existing, {
          recentSessions: page.items,
          lastActivity: summary.lastActivity,
          sessionCount: summary.sessionCount,
          scopesKey: projectScopesKey(summary),
          recentLimit: step.limit,
        });
        this.#callbacks.onProjectSessions?.(step.directory, page.items);
      } else {
        if (isProjectTasksFresh(existing, summary, this.#settings)) return;
        if (
          this.#deliveredTasks.get(step.directory) ===
            (summary.taskVersion ?? 0)
        ) return;
        const taskStamp = tasksAttemptStamp(
          summary,
          this.#settings,
          step.cursor,
        );
        this.#attemptedTasks.set(step.directory, taskStamp);
        const page = await this.#rpc.projectTasks(
          step.directory,
          step.cursor,
          step.limit,
          signal,
        );
        if (signal.aborted) return;
        const version = summary.taskVersion ?? 0;
        const continuing = existing && existing.taskVersion === version &&
          existing.tasksPageSize === step.limit && step.cursor !== undefined;
        const merged = continuing ? [...existing.tasks] : [];
        const byID = new Map(merged.map((t) => [t.id, t]));
        for (const task of page) byID.set(task.id, task);
        const tasks = [...byID.values()].sort((a, b) =>
          a.order - b.order || a.id.localeCompare(b.id)
        );
        const complete = page.length < step.limit;
        const nextCursor = !complete && page.length > 0
          ? encodeTaskCursor(page[page.length - 1])
          : null;
        await this.#savePatch(step.directory, summary, existing, {
          tasks,
          taskVersion: version,
          tasksPageSize: step.limit,
          tasksComplete: complete,
          tasksCursor: nextCursor,
        });
        this.#callbacks.onProjectTasks?.(step.directory, tasks);
      }
    } catch (error) {
      if (
        recoveryGeneration !== undefined && !signal.aborted &&
        isNonRetryableAuthFailure(error)
      ) {
        this.#blockSessionsUntilRecovery(step.directory, recoveryGeneration);
      }
      // Background metadata hydration is best-effort and never surfaces notices.
    }
  }

  #blockSessionsUntilRecovery(directory: string, generation: number): void {
    if (generation === this.#recoveryGeneration) {
      this.#authBlockedSessions = true;
    } else {
      // The attempt predates recovery. Let the scheduler retry its stamp.
      this.#attemptedSessions.delete(directory);
    }
  }

  async #savePatch(
    directory: string,
    summary: ProjectSummary,
    existing: CachedProject | undefined,
    patch: Partial<CachedProject>,
  ): Promise<void> {
    await this.#cache.saveProject(
      patchCachedProject(
        directory,
        existing,
        patch,
        projectScopesKey(summary),
      ),
    );
  }
}
