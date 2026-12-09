// SPDX-License-Identifier: LGPL-3.0-only

export interface FetchIdentity {
  instanceID: string | null;
  id: string;
}

export interface FetchContext {
  currentSession?: FetchIdentity;
  currentProject?: FetchIdentity;
  currentTask?: FetchIdentity;
}

/** Inputs from the respective owners, not scheduling priority from the wire. */
export type FetchDemand =
  | { kind: "attentionSummary" }
  | {
    kind: "content";
    session: FetchIdentity & { instanceID: string };
    /** Membership in the owner's authoritative attention summary. */
    attention: boolean;
  }
  | { kind: "projectTasks"; project: FetchIdentity }
  | { kind: "taskSessions"; project: FetchIdentity; task: FetchIdentity }
  | { kind: "programsAndProjects" }
  | { kind: "recentSessions"; project: FetchIdentity }
  | { kind: "tasksPage"; project: FetchIdentity };

export interface FetchTier {
  step: "0b" | 1 | "1a" | 2 | 3 | 4 | 5 | 6 | 7;
  lane: "interactive" | "background";
  reservation?: "current" | "attention";
}

export const FETCH_SLOTS = Object.freeze({
  current: 1,
  attention: 1,
  background: 1,
});

function sameIdentity(a: FetchIdentity, b: FetchIdentity | undefined): boolean {
  return b !== undefined && a.instanceID === b.instanceID && a.id === b.id;
}

/** D148 fetch order. Step 0 is a local paint, not a fetch. */
export function fetchTier(
  demand: FetchDemand,
  context: FetchContext,
): FetchTier | undefined {
  switch (demand.kind) {
    case "attentionSummary":
      return { step: "0b", lane: "interactive" };
    case "content":
      if (sameIdentity(demand.session, context.currentSession)) {
        return { step: 1, lane: "interactive", reservation: "current" };
      }
      if (demand.attention) {
        return { step: "1a", lane: "interactive", reservation: "attention" };
      }
      return undefined;
    case "projectTasks":
      return sameIdentity(demand.project, context.currentProject)
        ? { step: 2, lane: "background" }
        : undefined;
    case "taskSessions":
      // The owner supplies the placement; it must be in the current project.
      if (!sameIdentity(demand.project, context.currentProject)) {
        return undefined;
      }
      return {
        step: sameIdentity(demand.task, context.currentTask) ? 3 : 4,
        lane: "background",
      };
    case "programsAndProjects":
      return { step: 5, lane: "background" };
    case "recentSessions":
      return sameIdentity(demand.project, context.currentProject)
        ? undefined
        : { step: 6, lane: "background" };
    case "tasksPage":
      return sameIdentity(demand.project, context.currentProject)
        ? undefined
        : { step: 7, lane: "background" };
  }
}
