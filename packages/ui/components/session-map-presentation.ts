// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionMapFilters } from "@otk/client";

export function sessionMapSummary(
  task: string | undefined,
  empty: boolean,
  closedCount: number,
  showClosed: boolean,
): string {
  if (!task) return "Opened work and discovered sessions.";
  if (!empty) return "Sessions in this task.";
  return `No open sessions in ${task}.${
    closedCount
      ? showClosed
        ? " Showing closed and archived sessions."
        : " Turn on Closed to see session history."
      : ""
  }`;
}

export function sessionMapToggles(
  filters: SessionMapFilters,
  counts: { closedCount: number; subsessionCount: number },
) {
  return [
    {
      key: "showClosed" as const,
      label: `Closed (${counts.closedCount})`,
      pressed: filters.showClosed,
    },
    {
      key: "showSubsessions" as const,
      label: `Sub-sessions (${counts.subsessionCount})`,
      pressed: filters.showSubsessions,
    },
  ];
}

/** The page owns its title; a selected session still gets a return crumb. */
export function showSessionMapCrumb(
  mapOpen: boolean,
  sessionID?: string,
): boolean {
  return !mapOpen && !!sessionID;
}

export function sessionMapEmptyMessage(
  query: string,
  hiddenHistory: boolean,
): string {
  return query.trim()
    ? "No matching sessions"
    : hiddenHistory
    ? "No sessions shown"
    : "No sessions yet";
}

export function sessionMapCreateOffer(hasTask: boolean): {
  label: string;
  tooltip: string;
  unshown: string;
  recovery: string;
} {
  return hasTask
    ? {
      label: "New session in this task",
      tooltip: "New session - start a conversation in this task.",
      unshown: "The new session did not open.",
      recovery: "Try creating a session again.",
    }
    : {
      label: "New task",
      tooltip: "New task - create a task and start a session in it.",
      unshown: "New task dialog did not open.",
      recovery: "Try creating a task again.",
    };
}

/** Hide the session breadcrumb row on project/task home and project-loading
 * views where no conversation or draft is open. */
export function isProjectHomeChrome(input: {
  hasConversation: boolean;
  hasProjectPane: boolean;
  loadingProject: boolean;
  hasTask: boolean;
}): boolean {
  return !input.hasConversation &&
    (input.hasProjectPane || input.loadingProject || input.hasTask);
}
