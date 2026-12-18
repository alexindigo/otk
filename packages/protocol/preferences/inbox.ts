// SPDX-License-Identifier: LGPL-3.0-only
import { booleanPreference, type PreferenceRegistry } from "../prefs.ts";
import { isHydrationLimit } from "../settings.ts";
export interface InboxPreferences {
  projectAgeing: number[];
  tasksFollowParent: boolean;
  hydrationRecentSessionsPerProject: number | "default";
  hydrationTasksPageSize: number | "default";
}
export const DEFAULT_PROJECT_AGEING: readonly number[] = [2, 8, 24].map((h) =>
  h * 3_600_000
);
const hydrationPreference = (value: unknown): value is number | "default" =>
  value === "default" || isHydrationLimit(value);
export function registerInboxPreferences(registry: PreferenceRegistry): void {
  registry.register({
    key: "tasksFollowParent",
    label: "Legacy task inheritance preference",
    default: false,
    validate: booleanPreference,
  });
  registry.register({
    key: "projectAgeing",
    label: "Project ageing thresholds",
    default: [...DEFAULT_PROJECT_AGEING],
    validate: (value): value is number[] =>
      Array.isArray(value) && value.length === 3 &&
      value.every((n, i) =>
        typeof n === "number" && Number.isFinite(n) && n > 0 &&
        (i === 0 || n > value[i - 1])
      ),
  });
  registry.register({
    key: "hydrationRecentSessionsPerProject",
    label: "Recent sessions cached per project",
    default: "default",
    validate: hydrationPreference,
  });
  registry.register({
    key: "hydrationTasksPageSize",
    label: "Tasks fetched per background page",
    default: "default",
    validate: hydrationPreference,
  });
}
