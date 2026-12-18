// SPDX-License-Identifier: LGPL-3.0-only
export const DEFAULT_RECENT_SESSIONS_PER_PROJECT = 10;
export const DEFAULT_TASKS_PAGE_SIZE = 50;
export const MIN_HYDRATION_LIMIT = 1;
export const MAX_HYDRATION_LIMIT = 500;

export interface HydrationSettings {
  recentSessionsPerProject: number;
  tasksPageSize: number;
}

export const DEFAULT_HYDRATION_SETTINGS: Readonly<HydrationSettings> = Object
  .freeze({
    recentSessionsPerProject: DEFAULT_RECENT_SESSIONS_PER_PROJECT,
    tasksPageSize: DEFAULT_TASKS_PAGE_SIZE,
  });

export function isHydrationLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= MIN_HYDRATION_LIMIT && value <= MAX_HYDRATION_LIMIT;
}

export function parseHydrationLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return isHydrationLimit(value) ? value : null;
}

export function hydrationSettingsFrom(value: unknown): HydrationSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid hydration settings");
  }
  const raw = value as Record<string, unknown>;
  if (
    !isHydrationLimit(raw.recentSessionsPerProject) ||
    !isHydrationLimit(raw.tasksPageSize)
  ) {
    throw new TypeError("Invalid hydration settings");
  }
  return {
    recentSessionsPerProject: raw.recentSessionsPerProject,
    tasksPageSize: raw.tasksPageSize,
  };
}

export function resolveHydrationSettings(
  server?: HydrationSettings,
  overrides?: {
    hydrationRecentSessionsPerProject?: number | "default";
    hydrationTasksPageSize?: number | "default";
  },
): HydrationSettings {
  const base = server ?? DEFAULT_HYDRATION_SETTINGS;
  return {
    recentSessionsPerProject:
      typeof overrides?.hydrationRecentSessionsPerProject === "number"
        ? overrides.hydrationRecentSessionsPerProject
        : base.recentSessionsPerProject,
    tasksPageSize: typeof overrides?.hydrationTasksPageSize === "number"
      ? overrides.hydrationTasksPageSize
      : base.tasksPageSize,
  };
}
