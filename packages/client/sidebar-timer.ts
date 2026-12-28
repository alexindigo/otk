// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectStatus } from "@otk/protocol";
import { age, type TimeText } from "./format.ts";

export type SidebarTiming =
  & { time: TimeText; title?: string }
  & (
    | { kind: "run"; tone: "muted" }
    | { kind: "attention" | "visit"; tone: "default" }
  );

const RUN_TITLE =
  "Time since the oldest active run was first recorded, not time spent working";

/** Format a left-sidebar project timer from the published lamp and stateSince. */
export function projectStatusTimer(
  status: ProjectStatus,
  stateSince: number | undefined,
  now: number,
): SidebarTiming | undefined {
  if (stateSince === undefined) return undefined;
  if (status === "working") {
    const time = age(stateSince, now, "working");
    return { kind: "run", tone: "muted", time, title: time.spoken };
  }
  if (status === "blocked" || status === "finished") {
    const time = age(stateSince, now, status);
    return { kind: "attention", tone: "default", time, title: time.spoken };
  }
  const time = age(
    stateSince,
    now,
    status === "dependencies" ? "dependencies" : "quiet",
  );
  return { kind: "visit", tone: "default", time, title: time.spoken };
}

/** D79: choose a clock and tone from the published lamp, never from age.
 * Project rows pass scope `"project"` with `stateSince`; right-panel Sessions
 * headings omit scope and keep their active-run timer over `runStartedAt`. */
export function sidebarTimer(
  status: ProjectStatus,
  since: number | undefined,
  now: number,
  scope?: "project",
): SidebarTiming | undefined {
  if (scope === "project") return projectStatusTimer(status, since, now);
  if (status === "working") {
    return since === undefined ? undefined : {
      kind: "run",
      tone: "muted",
      time: age(since, now, "run"),
      title: RUN_TITLE,
    };
  }
  return undefined;
}
