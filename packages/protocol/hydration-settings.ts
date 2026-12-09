// SPDX-License-Identifier: LGPL-3.0-only

/** Effective server configuration for the sidebar's background pages. */
export interface HydrationSettings {
  readonly recentSessionsPerProject: number;
  readonly tasksPageSize: number;
}

function validPageSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 1 && value <= 500;
}

/** Absence or invalid data makes only this optional policy unavailable. */
export function hydrationSettingsFrom(
  value: unknown,
): HydrationSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { recentSessionsPerProject, tasksPageSize } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "recentSessionsPerProject") ||
    !Object.hasOwn(value, "tasksPageSize") ||
    !validPageSize(recentSessionsPerProject) || !validPageSize(tasksPageSize)
  ) return;
  return { recentSessionsPerProject, tasksPageSize };
}
