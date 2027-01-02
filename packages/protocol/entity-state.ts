// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectStatus } from "./inbox.ts";
import type { SessionMetadata } from "./index.ts";
import type { PublicFailure } from "./requests.ts";
import type { SessionSettlement, TerminalOutcome } from "./supervision.ts";

export type EntityKind =
  | "session"
  | "task"
  | "checkout"
  | "project"
  | "program"
  | "archive"
  | "global";
export type BlockedCause =
  | "permission"
  | "question"
  | "form"
  | "operation"
  | "failure"
  | "failedHelper";
export interface EntityCounts {
  blocked: number;
  working: number;
  finished: number;
  unseen: number;
}
/** Body-free request evidence. The client request-lifetime owner alone supplies
 * arrivedAt in its local clock domain; server evidence never invents that clock. */
export interface EntityRequestEvidence {
  id: string;
  arrivedAt?: number;
}
export type HelperDisposition = "running" | "needsYou" | "finished" | "opened";
export type ComposerLinkState = "none" | "idle" | "running";
export interface EntityLamp {
  state: ProjectStatus;
  working?: boolean;
}
export interface TaskHelpers {
  counts: Record<Exclude<HelperDisposition, "opened">, number> & {
    opened?: number;
  };
  /** Concatenated in HELPER_LAMP_ORDER, with each group's length in counts. */
  ids: string[];
  /** The counted helpers only, not the entire ancestry task. */
  lamps?: {
    all: EntityLamp;
    groups: Record<Exclude<HelperDisposition, "opened">, EntityLamp> & {
      opened?: EntityLamp;
    };
  };
}
/** The session's own currently running shells. No session verdict on a row. */
export interface RunningShells extends EntityLamp {
  state: "working" | "none";
  count: number;
  items: readonly {
    id: string;
    label: string;
    title: string;
    startedAt?: number;
    command?: string;
    stalledSince?: number;
  }[];
}
export interface SessionEvidence {
  settlement?: SessionSettlement;
  /** Admitted input or result work owned by this session, not descendants. */
  continuation?: true;
  helper?: HelperDisposition;
  /** Wall-clock time when the entity owner first observed this needs-you interval. */
  waitingSince?: number;
  /** Positive execution clock from the adapter, retained across its terminal transition. */
  run?: { startedAt: number; endedAt?: number };
  /** Positive fresh work evidence, including when a blocker wins. */
  work: boolean;
  /** Identities that contributed to own work, never operation receipts. */
  workIDs?: readonly string[];
  /** Fresh own native execution, separate from shells and OTK operations. */
  nativeRun?: true;
  permissions: number;
  /** Native requests before approval policy hiding. Absent on older peers. */
  nativePendingPermissions?: number;
  questions: number;
  descendants: EntityCounts & {
    /** Positive work, independent of the winning lamp. Absent on older peers. */
    activeWork?: number;
    /** Descendants with native permissions or questions, not unseen failures. */
    pendingInputs?: number;
  };
  /** Reserve the dock without retaining an actionable permission. */
  permissionSlotHeld?: true;
  requests?: {
    permissions: readonly EntityRequestEvidence[];
    questions: readonly EntityRequestEvidence[];
  };
  liveWork?: readonly {
    id: string;
    kind: "execution" | "helper";
    label: string;
    title: string;
    startedAt?: number;
    state: ProjectStatus;
  }[];
  retry?: { attempt: number; message?: string; next?: number };
  failure?: PublicFailure;
  /** A current diagnostic observation, not proof that a native run failed. */
  error?: true;
}
export interface EntityState {
  kind: EntityKind;
  id: string;
  state: ProjectStatus;
  cause?: BlockedCause;
  previous: ProjectStatus;
  counts: EntityCounts;
  /** D92: proved top-level sessions in this checkout. Bodies and helpers are leased separately. */
  discovered?: {
    /** Legacy wire count for older clients. New consumers use the roster. */
    roots: number;
    members: number;
    roster?: readonly DiscoveredRoot[];
  };
  /** D76: explicit open retains the view without affecting the attention lamp. */
  opened?: true;
  /** D101: time this view was opened; absent for marks without a recorded time. */
  openedAt?: number;
  /** Running PTYs; separate from the session's own native activity. */
  dependencies?: number;
  /** Sessions with unsent composer drafts contributing to this entity's amber lamp. */
  unsentDrafts?: number;
  /** Live terminals owned by this session, independent of dock visibility. */
  terminals?: { count: number; running: number };
  /** Aggregate work evidence, even when another state wins the lamp (D78). */
  liveWork?: true;
  /** Oldest proven start among the aggregate's live member executions or shells. */
  runStartedAt?: number;
  /** Wall-clock ms when this project's published lamp state last changed. */
  stateSince?: number;
  terminal?: number;
  /** Stable record identity for a native helper run, separate from its clock. */
  runID?: string;
  outcome?: TerminalOutcome;
  terminalOrigin?: "live" | "historical";
  /** A live observation of this exact terminal survives historical enrichment. */
  terminalObservedLive?: boolean;
  evidence?: SessionEvidence;
  /** Published only for the socket's selected session; independent of its lamp. */
  composerLink?: ComposerLinkState;
  /** Published only for the socket's selected session; owning task entity key. */
  taskKey?: string;
  /** D66/D58: ordered helpers belonging to this task. */
  helpers?: TaskHelpers;
  /** Fresh shell inventory belonging only to this session. */
  shells?: RunningShells;
  /** Aggregates blocked only by permissions: those requests' identities, so
   * the client derives the same per-request grace as for each member. */
  requests?: readonly EntityRequestEvidence[];
}
export type DiscoveredRoot = Pick<
  SessionMetadata,
  "id" | "directory" | "title" | "timeCreated" | "timeUpdated"
>;
export const discoveredRoot = (
  { id, directory, title, timeCreated, timeUpdated }: DiscoveredRoot,
): DiscoveredRoot => ({ id, directory, title, timeCreated, timeUpdated });
/** IDs are opaque and connection-local. No path or session identity is rewritten. */
export const entityKey = (kind: EntityKind, id: string): string =>
  `${kind}:${id}`;

const ENTITY_KINDS: ReadonlySet<string> = new Set<EntityKind>([
  "session",
  "task",
  "checkout",
  "project",
  "program",
  "archive",
  "global",
]);

/** Inverse of `entityKey`; returns undefined for unrecognized keys. */
export function parseEntityKey(
  key: string,
): readonly [EntityKind, string] | undefined {
  const separator = key.indexOf(":");
  if (separator <= 0) return undefined;
  const kind = key.slice(0, separator);
  if (!ENTITY_KINDS.has(kind)) return undefined;
  return [kind as EntityKind, key.slice(separator + 1)];
}

/** Whether an entity carries a non-idle lamp, dependency, or count. */
export function entityHasActiveLamp(value: EntityState | undefined): boolean {
  return !!value && (
    value.state !== "none" ||
    (value.dependencies ?? 0) > 0 ||
    (value.unsentDrafts ?? 0) > 0 ||
    value.liveWork === true ||
    value.counts.blocked > 0 ||
    value.counts.working > 0 ||
    value.counts.finished > 0 ||
    value.counts.unseen > 0
  );
}

/** D82: transcript residency beyond the open session borrows the own verdict. */
export function entityRetainsTranscript(
  value: EntityState | undefined,
): value is EntityState & { kind: "session" } {
  return value?.kind === "session" &&
    (value.state === "working" || value.state === "blocked" ||
      value.state === "finished");
}

/** Keep attention and published helpers reachable (D62/D72). */
export function entityRequiresVisibility(
  value: EntityState | undefined,
): boolean {
  return !!value && (value.state !== "none" ||
    (value.dependencies ?? 0) > 0 ||
    (value.unsentDrafts ?? 0) > 0 ||
    (value.evidence?.helper !== undefined &&
      value.evidence.helper !== "opened"));
}

/** A view keeps both mandatory sessions and sessions explicitly opened (D76). */
export function entityRetainsVisibility(
  value: EntityState | undefined,
): boolean {
  return value?.opened === true || entityRequiresVisibility(value);
}

/** D69/D70: a task's identity is independent of checkout and view. */
export const taskEntityID = (
  kind: "task" | "session" | "discovered",
  id: string,
): string => `${kind}/${id}`;
