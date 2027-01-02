// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestMetadata } from "./request-metadata.ts";
import type {
  BlockedCause,
  EntityCounts,
  EntityState,
  HelperDisposition,
} from "./entity-state.ts";
import type { PublicFailure } from "./requests.ts";
import type { ContentSession } from "./content.ts";
import type { CreatedSessionApproval } from "./approvals.ts";
export type TaskCreateCorrelation =
  | { kind: "identity"; key: string }
  | { kind: "marker"; key: string };
export const inboxRequestMetadata: Readonly<Record<string, RequestMetadata>> = {
  "tasks.createSession": {
    kind: "mutation",
    pending: "Creating session",
    choiceCustody: true,
  },
  "inbox.get": { kind: "read", pending: "Loading projects" },
  "projects.list": { kind: "read", pending: "Loading projects" },
  "projects.add": {
    kind: "mutation",
    pending: "Adding project",
    suppressLamp: true,
  },
  "projects.inactive": {
    kind: "mutation",
    pending: "Saving project",
    suppressLamp: true,
  },
  "projects.move": {
    kind: "mutation",
    pending: "Saving project order",
    choiceCustody: true,
  },
  "programs.create": {
    kind: "mutation",
    pending: "Creating program",
    choiceCustody: true,
  },
  "programs.rename": {
    kind: "mutation",
    pending: "Renaming program",
    choiceCustody: true,
  },
  "programs.delete": {
    kind: "mutation",
    pending: "Deleting program",
    choiceCustody: true,
  },
  "programs.move": {
    kind: "mutation",
    pending: "Saving program order",
    choiceCustody: true,
  },
  "programs.assign": {
    kind: "mutation",
    pending: "Moving project",
    choiceCustody: true,
  },
  "programs.auto": { kind: "mutation", pending: "Saving setting" },
  "execution.get": { kind: "read", pending: "Loading execution setting" },
  "signing.state": { kind: "read", pending: "Loading signing settings" },
  "signing.set": { kind: "mutation", pending: "Saving signing setting" },
  "signing.volunteer": { kind: "mutation", pending: "Saving signing key" },
  "signing.peers.add": { kind: "mutation", pending: "Adding signing peer" },
  "signing.peers.remove": {
    kind: "mutation",
    pending: "Removing signing peer",
  },
  "signing.peers.accept": { kind: "mutation", pending: "Saving peer access" },
  "signing.sshHosts.upsert": {
    kind: "mutation",
    pending: "Saving SSH host alias",
  },
  "signing.sshHosts.remove": {
    kind: "mutation",
    pending: "Removing SSH host alias",
  },
  "execution.set": { kind: "mutation", pending: "Saving execution setting" },
  "execution.paths.edit": {
    kind: "mutation",
    pending: "Saving container paths",
  },
  "templates.paths.edit": {
    kind: "mutation",
    pending: "Saving template paths",
  },
  "programs.container": {
    kind: "mutation",
    pending: "Saving container setting",
  },
  "programs.container.start": {
    kind: "mutation",
    pending: "Starting container",
  },
  "programs.container.stop": {
    kind: "mutation",
    pending: "Stopping container",
  },
  "programs.container.applyTemplate": {
    kind: "mutation",
    pending: "Applying template changes",
  },
  "programs.container.upgrade": {
    kind: "mutation",
    pending: "Upgrading container",
  },
  "programs.container.drain": {
    kind: "mutation",
    pending: "Draining container",
  },
  "programs.container.cancelDrain": {
    kind: "mutation",
    pending: "Cancelling container drain",
  },
  "projects.visit": {
    kind: "mutation",
    pending: "Saving project visit",
    presentation: "bookkeeping",
  },
  "projects.scan": { kind: "read", pending: "Finding projects" },
  "projects.templates": { kind: "mutation", pending: "Saving paths" },
  "tasks.list": { kind: "read", pending: "Loading tasks" },
  "tasks.sessionsList": { kind: "read", pending: "Loading task sessions" },
  "tasks.destination": { kind: "read", pending: "Finding session task" },
  "tasks.select": { kind: "read", pending: "Selecting task" },
  "tasks.open": {
    kind: "mutation",
    pending: "Opening task",
    presentation: "bookkeeping",
  },
  "tasks.create": { kind: "mutation", pending: "Creating task" },
  "tasks.promote": {
    kind: "mutation",
    pending: "Saving session as a task",
    presentation: "bookkeeping",
    choiceCustody: true,
  },
  "tasks.rename": {
    kind: "mutation",
    pending: "Renaming task",
    choiceCustody: true,
  },
  "tasks.reorder": { kind: "mutation", pending: "Saving task order" },
  "tasks.close": {
    kind: "mutation",
    pending: "Closing task",
    choiceCustody: true,
  },
  "tasks.addSession": {
    kind: "mutation",
    pending: "Adding to task",
    choiceCustody: true,
  },
  "tasks.moveSession": {
    kind: "mutation",
    pending: "Moving session",
    choiceCustody: true,
  },
  "tasks.removeSession": { kind: "mutation", pending: "Removing from task" },
  "tasks.sessions": { kind: "mutation", pending: "Saving task sessions" },
  "sessions.seen": {
    kind: "mutation",
    pending: "Saving viewed conversation",
    presentation: "bookkeeping",
  },
  "sessions.finishes": { kind: "read", pending: "Loading session activity" },
  "sessions.opened": {
    kind: "mutation",
    pending: "Saving open session",
    presentation: "bookkeeping",
  },
  "sessions.acknowledge": { kind: "mutation", pending: "Clearing attention" },
};
export type AcknowledgeScope = { scope: "helpers"; task: string } | {
  scope: "subtree";
  sessionID: string;
};
export interface AcknowledgedSessions {
  sessions: { sessionID: string; terminal: number; runID?: string }[];
  /** Legacy receipt replay; D91 acknowledgements never close sessions. */
  closed?: string[];
}
/** Inbox metadata is server-local; callers pair it with their connection ID. */
export type ProjectInactivePolicy = "active" | "inactive";
export interface ProjectRecord {
  directory: string;
  added: boolean;
  inactive: boolean;
  lastVisit: number;
  inactiveAt?: number;
  policy?: ProjectInactivePolicy;
}
export interface AddedProject extends ProjectRecord {
  /** The saved project-order identity, absent from older add receipts. */
  otkProjectID?: string;
}
export interface TaskRecord {
  id: string;
  directory: string;
  name: string;
  order: number;
  sessions: string[];
  closeRevision?: number;
  closed?: true;
  reopenSession?: string;
}
export interface TaskDestination {
  directory: string;
  hierarchy: import("./session-hierarchy.ts").SessionHierarchyNode;
  task?: TaskRecord;
  deleted?: boolean;
}
/** Task visibility observed by an explicit Open of an existing member. */
export type TaskOpenWitness = {
  id: string;
  closeRevision: number;
};
/** D78: one order for aggregate lamps. D7 navigation uses the same ranks. */
export const ROLLUP_PRIORITY = [
  "blocked",
  "finished",
  "working",
  "dependencies",
  "none",
] as const;
export type ProjectStatus = typeof ROLLUP_PRIORITY[number];
/** Combine published states for an aggregate lamp, never an individual session. */
export function rollupStatus(
  ...states: (ProjectStatus | undefined)[]
): ProjectStatus {
  return ROLLUP_PRIORITY.find((state) => states.includes(state)) ??
    "none";
}
/** Navigation ranks published session states; membership and ties are its own. */
export const urgentStatus = rollupStatus;

/** Fold the entity owner's incremental counts, including direct checkout inputs. */
export function aggregateTransition(
  { counts, forms, graced, dependencies, operation }: {
    counts: EntityCounts;
    forms: number;
    graced: number;
    dependencies: number;
    operation?: "working" | "blocked";
  },
): {
  rule: string;
  state: ProjectStatus;
  cause?: BlockedCause;
  liveWork: boolean;
} {
  const state = rollupStatus(
    counts.blocked || forms ? "blocked" : undefined,
    operation,
    counts.working ? "working" : undefined,
    counts.finished ? "finished" : undefined,
    dependencies ? "dependencies" : undefined,
  );
  const cause: BlockedCause | undefined = state !== "blocked"
    ? undefined
    : !counts.blocked
    ? forms ? "form" : "operation"
    : !forms && operation !== "blocked" && graced === counts.blocked
    ? "permission"
    : undefined;
  return {
    rule: cause ? `aggregate.${cause}` : `aggregate.${state}`,
    state,
    cause,
    liveWork: counts.working > 0 || operation === "working",
  };
}

/** Helper group lamps describe the disposition, not each session's own lamp. */
export const HELPER_LAMP_STATE = {
  needsYou: "blocked",
  running: "working",
  finished: "finished",
  opened: "none",
} as const satisfies Record<HelperDisposition, ProjectStatus>;
export const HELPER_LAMP_ORDER: readonly HelperDisposition[] =
  (Object.keys(HELPER_LAMP_STATE) as HelperDisposition[]).sort((a, b) =>
    ROLLUP_PRIORITY.indexOf(HELPER_LAMP_STATE[a]) -
    ROLLUP_PRIORITY.indexOf(HELPER_LAMP_STATE[b])
  );
/**
 * Reserved `canonicalRoot` of a removed checkout whose repository cannot be
 * determined. Not a path, so it can never name a project row.
 */
export const UNKNOWN_REPOSITORY = "otk:unknown-repository";
/** Connection-local repository identity; checkout roots are explicit native facts. */
export interface ProjectTopology {
  /** Native repository ID, independent of the sidebar group. */
  repoID: string;
  /** Identity owner's group key. Legacy/injected topology can omit it. */
  group?: string;
  /** Instance-qualified native group when the legacy repository ID is insufficient. */
  nativeGroup?: string;
  /** The project's anchor, or `UNKNOWN_REPOSITORY`. */
  canonicalRoot: string;
  leafDirectory: string;
  /** Absent for the canonical checkout's direct leaf. */
  parentDirectory?: string;
}
export const projectTopologyGroup = (
  topology?: ProjectTopology,
): string | undefined =>
  topology && (remoteProjectGroup(topology) ?? topology.nativeGroup ??
    `repo:${topology.repoID}`);
export const remoteProjectGroup = (
  topology?: Pick<ProjectTopology, "group" | "repoID">,
): string | undefined =>
  topology?.group !== `repo:${topology?.repoID}` ? topology?.group : undefined;
export interface ProjectSummaryFacts {
  presentation?: Pick<
    import("./catalogs/project.ts").CatalogProject,
    "id" | "name" | "color"
  >;
  /** Running PTYs in this checkout, including those with a deleted owner. */
  dependencies?: number;
  /** Pending location-owned forms; not fabricated sessions or session counts. */
  locationForms?: number;
  directory: string;
  /** Population authority, independent of acquired session membership. */
  hasSessions?: boolean;
  status: ProjectStatus | null;
  sessionCount: number | null;
  unseenCount: number | null;
  lastActivity: number | null;
  authority: "current" | "stale" | "unknown";
}
export type AttentionKind = "permission" | "question" | "form" | "finished";
export interface AttentionEntry {
  sessionID: string;
  kinds: AttentionKind[];
}
export function encodeTaskCursor(
  task: Pick<TaskRecord, "order" | "id">,
): string {
  return `${task.order}:${task.id}`;
}
export function parseTaskCursor(
  cursor: string,
): { order: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0 || separator === cursor.length - 1) return null;
  const rawOrder = cursor.slice(0, separator);
  if (!/^\d+$/.test(rawOrder)) return null;
  const order = Number(rawOrder);
  if (!Number.isSafeInteger(order)) return null;
  return { order, id: cursor.slice(separator + 1) };
}
export function paginateTasks(
  tasks: readonly TaskRecord[],
  cursor?: string,
  limit?: number,
): TaskRecord[] {
  let start = 0;
  if (cursor !== undefined) {
    const parsed = parseTaskCursor(cursor);
    if (!parsed) throw new TypeError("Invalid task cursor");
    start = tasks.length;
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (
        task.order > parsed.order ||
        (task.order === parsed.order && task.id > parsed.id)
      ) {
        start = i;
        break;
      }
    }
  }
  return limit === undefined
    ? tasks.slice(start)
    : tasks.slice(start, start + limit);
}
export interface ProjectSummary extends ProjectSummaryFacts {
  topology?: ProjectTopology;
  /** Availability is independent of durable affiliation and activity policy. */
  availability?: "present" | "removed" | "unknown";
  /** Proven removed worktree; independent of manual inactive policy and lamps. */
  archived?: boolean;
  /** Exact native owners, including several repositories sharing one path. */
  memberships?: readonly {
    source: string;
    repoID: string;
    directory: string;
    leafDirectory: string;
    availability: "present" | "removed" | "unknown";
    kind: "checkout" | "worktree" | "unknown";
    inventory?: "current" | "unknown";
  }[];
  /** Exact native list/task scopes owned by this checkout, never rewritten paths. */
  scopes?: readonly string[];
  /** Canonical rows roll up the repo; direct retains only that checkout. */
  direct?: ProjectSummaryFacts;
  /** Monotonic durable per-directory task mutation counter (0 when untouched). */
  taskVersion?: number;
}
export interface InboxSnapshot {
  projects: ProjectRecord[];
  tasks: TaskRecord[];
  seen: Record<string, number>;
  finishes: Record<string, number>;
  /** Per-user server projection; consumers never reconstruct it from status. */
  supervision?: Record<string, import("./supervision.ts").Supervision>;
  pathTemplates: string[];
  /** Server-side template discovery; index discovery is projected from the index. */
  discovered?: string[];
  discoveryError?: string;
  discoveryFailure?: PublicFailure;
  /** Additive server-owned scalar projection; no session data is needed by rows. */
  summaries?: Record<string, ProjectSummary>;
  /** Per-user single state model, keyed by entityKey(kind, id). */
  entities?: Record<string, EntityState>;
  /** Sessions currently requiring attention, filtered by view.attentionWatermark. */
  attention?: readonly AttentionEntry[];
}

/** Inbox map order is a wire property, never a mutation or delivery order. */
export function inboxSnapshotRecord<T>(
  entries: Iterable<readonly [string, T]>,
): Record<string, T> {
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  );
}
export interface InboxVersion {
  generation: string;
  revision: number;
}
/** Affected rows only. These owner revisions do not advance either view stream. */
export interface TaskProjectionReceipt {
  inbox: InboxVersion & {
    tasks: TaskRecord[];
    entityRevision: number;
    entities: { key: string; value: EntityState | null }[];
  };
  index: {
    revision: number;
    families: {
      id: string;
      hierarchy: import("./session-hierarchy.ts").SessionHierarchyNode;
    }[];
  };
}
export interface InboxBaseline extends InboxVersion {
  epoch?: number;
  /** Canonical directory whose complete task set `inbox.tasks` carries;
   * `null` for an explicitly unscoped view snapshot (`tasks: []`);
   * omitted on full connection-wide `inbox.get` baselines. */
  taskDirectory?: string | null;
  inbox: InboxSnapshot;
  summaryRevision?: number;
  taskRevision?: number;
  entityRevision?: number;
}
/** Selection-scoped metadata carried alongside connection-wide entity state
 * so stale viewEpoch frames cannot overwrite a newer selection. */
export interface EntitySelectionState {
  epoch: number;
  sessionID: string;
  composerLink?: import("./entity-state.ts").ComposerLinkState;
  taskKey?: string;
}
export type EntitySelectionFrame =
  | EntitySelectionState
  | { epoch: number; sessionID: null };

export type InboxOp =
  | { op: "project.upsert"; project: ProjectRecord }
  | { op: "project.remove"; directory: string }
  | { op: "task.upsert"; task: TaskRecord }
  | { op: "task.remove"; id: string }
  | { op: "seen"; sessionID: string; time: number }
  | { op: "finish"; sessionID: string; time: number }
  | {
    op: "supervision";
    sessionID: string;
    value: import("./supervision.ts").Supervision | null;
  }
  | { op: "templates"; values: string[] }
  | { op: "discovery"; directories: string[]; failure?: PublicFailure };
/** The first configured directory template that accepts a project name. */
export function projectBaseTemplate(
  templates: readonly string[],
): string | undefined {
  return templates.find((template) => template.includes("{project}"));
}

/** Substitute literally; a name can contain replacement tokens such as $&. */
export function previewProjectDirectory(
  template: string,
  name: string,
): string {
  return template.replace("{project}", () => name.trim()).replace(/\/+$/, "");
}

/** Feature-owned contracts, composed by the open RPC interface. */
export interface InboxRpcMethods {
  "inbox.get": { params: Record<string, never>; result: InboxBaseline };
  "projects.list": { params: Record<string, never>; result: ProjectRecord[] };
  "projects.add": {
    params: { directory?: string; name?: string; create?: boolean };
    result: AddedProject & { sessionID?: string };
  };
  "projects.inactive": {
    params: { directory: string; inactive: boolean };
    result: ProjectRecord;
  };
  "projects.move": {
    params: import("./project-order.ts").ProjectMove;
    result:
      & { revision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.create": {
    params: import("./programs.ts").ProgramCreate;
    result:
      & { id: string; revision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.rename": {
    params: { id: string; name: string };
    result:
      & { revision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.delete": {
    params: { id: string };
    result:
      & { revision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.move": {
    params: import("./programs.ts").ProgramMove;
    result:
      & { revision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.assign": {
    params: import("./programs.ts").ProgramAssign;
    result:
      & { revision: number; orderRevision: number }
      & import("./programs.ts").CollectionProjectionReceipt;
  };
  "programs.auto": {
    params: { value: boolean };
    result: { revision: number };
  };
  "execution.get": {
    params: { scope: import("./programs.ts").ExecutionScope };
    result: import("./programs.ts").ExecutionState;
  };
  "execution.set": {
    params: import("./programs.ts").ExecutionSet;
    result: { revision: number };
  };
  "signing.state": {
    params: Record<string, never>;
    result: import("./signing.ts").SigningFrame;
  };
  "signing.set": {
    params: import("./signing.ts").SigningSet;
    result: { revision: number };
  };
  "signing.volunteer": {
    params: import("./signing.ts").SigningVolunteer;
    result: { revision: number };
  };
  "signing.peers.add": {
    params: { address: string };
    result: { revision: number };
  };
  "signing.peers.remove": {
    params: { id: string };
    result: { revision: number };
  };
  "signing.peers.accept": {
    params: { accept: boolean };
    result: { revision: number };
  };
  "signing.sshHosts.upsert": {
    params: import("./signing.ts").SigningSshHost;
    result: { revision: number };
  };
  "signing.sshHosts.remove": {
    params: import("./signing.ts").SigningSshHostRemove;
    result: { revision: number };
  };
  "programs.container": {
    params: import("./programs.ts").ProgramContainer;
    result: { revision: number };
  };
  "programs.container.start": {
    params: import("./programs.ts").ProgramContainerAction;
    result: true;
  };
  "programs.container.stop": {
    params: import("./programs.ts").ProgramContainerAction;
    result: true;
  };
  "programs.container.applyTemplate": {
    params: { instance: string };
    result: true;
  };
  "programs.container.upgrade": {
    params: { instance: string };
    result: { drainID: string; targetInstance?: string };
  };
  "programs.container.drain": {
    params: { instance: string; target?: string };
    result: { drainID: string; targetInstance: string };
  };
  "programs.container.cancelDrain": {
    params: { instance: string };
    result: true;
  };
  "execution.paths.edit": {
    params: import("./programs.ts").ExecutionPathEdit;
    result: { revision: number };
  };
  "templates.paths.edit": {
    params: import("./programs.ts").TemplatePathEdit;
    result: { revision: string };
  };
  "projects.visit": {
    params: { directory: string; active?: boolean };
    result: ProjectRecord | null;
  };
  "projects.scan": { params: Record<string, never>; result: string[] };
  "projects.templates": { params: { templates: string[] }; result: string[] };
  "tasks.list": {
    params: { directory?: string; cursor?: string; limit?: number };
    result: TaskRecord[];
  };
  "tasks.sessionsList": {
    params: { taskID: string };
    result: import("./session-list.ts").SessionStructure[];
  };
  "tasks.destination": {
    params: { sessionID: string };
    result: TaskDestination | null;
  };
  "tasks.select": {
    params: { id: string; preferred?: string };
    result: {
      task: TaskRecord;
      sessionID?: string;
      destination?: TaskDestination;
    } | null;
  };
  "tasks.open": {
    params: {
      id: string;
      sessionID: string;
      closeRevision: number;
      explicit?: boolean;
    };
    result: TaskRecord;
  };
  "tasks.create": {
    params: { directory: string; name: string; sessions?: string[] };
    result: TaskRecord;
  };
  "tasks.createSession": {
    params: ({ taskID: string } | { directory: string; name?: string }) & {
      instance?: string;
      slot?: string;
      correlationKey?: string;
      permissionAuto?: boolean;
      waitFor?: Extract<
        import("./programs.ts").DesiredExecution,
        { mode: "container" }
      >;
    };
    result: {
      task: TaskRecord;
      session: ContentSession;
      approval?: CreatedSessionApproval;
    };
  };
  "tasks.promote": {
    params: { sessionID: string; name?: string };
    result: TaskRecord;
  };
  "tasks.rename": { params: { id: string; name: string }; result: TaskRecord };
  "tasks.reorder": {
    params: { directory: string; ids: string[] };
    result: TaskRecord[];
  };
  "tasks.close": { params: { id: string }; result: null };
  "tasks.addSession": {
    params: { id: string; sessionID: string };
    result: TaskRecord;
  };
  "tasks.moveSession": {
    params: {
      id: string;
      sessionID: string;
      destination: { kind: "task"; id: string } | { kind: "discovered" } | {
        kind: "new";
        name: string;
      };
    };
    result: TaskRecord | null;
  };
  "tasks.removeSession": {
    params: { id: string; sessionID: string };
    result: TaskRecord;
  };
  /** Intentional complete replacement, not an add/remove intent. */
  "tasks.sessions": {
    params: { id: string; sessions: string[] };
    result: TaskRecord;
  };
  "sessions.seen": {
    params: { sessionID: string; terminal: number; runID?: string };
    result: number;
  };
  "sessions.opened": {
    params: { sessionID: string; opened: boolean; task?: TaskOpenWitness };
    result: boolean;
  };
  "sessions.acknowledge": {
    params: AcknowledgeScope;
    result: AcknowledgedSessions;
  };
  "sessions.finishes": {
    params: Record<string, never>;
    result: Record<string, number>;
  };
}

export interface InboxRequestReceipts {
  "project-session": ProjectRecord & { sessionID: string };
  task: TaskRecord;
  tasks: TaskRecord[];
  "task-closed": { taskID: string; closed: true };
  "task-move": TaskRecord | null;
  project: AddedProject;
  "project-visit": ProjectRecord | null;
  "project-order-move": true;
  "program-created": string;
  "program-changed": true;
  "container-drain-started": { drainID: string; targetInstance?: string };
  "container-drain-resumed": { drainID: string; targetInstance: string };
  "template-paths-edited": { revision: string };
  "signing-changed": true;
  "project-templates": string[];
  "session-seen": number;
  "session-opened": boolean;
  "session-acknowledge": AcknowledgedSessions;
}
