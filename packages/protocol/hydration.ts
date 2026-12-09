// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState } from "./entity-state.ts";
import type {
  InboxVersion,
  ProjectRecord,
  ProjectSummary,
  TaskRecord,
} from "./inbox.ts";
import type { IndexMetadata } from "./index.ts";
import type { Program, ProgramMembership } from "./programs.ts";
import type { RequestMetadata } from "./request-metadata.ts";

/** Project and task identifiers are exact Inbox keys, not path inputs. */
export type HydrationScope =
  | { kind: "projectTasks"; project: string }
  | { kind: "taskSessions"; task: string }
  | { kind: "programsAndProjects" }
  /** The page also carries the tasks referenced by the returned sessions. */
  | { kind: "recentSessions"; project: string; n: number }
  | { kind: "tasksPage"; project: string; cursor?: string; size: number };

/** Shared descriptor identity; input object property order is irrelevant. */
export function hydrationScopeKey(scope: HydrationScope): string {
  switch (scope.kind) {
    case "projectTasks":
      return JSON.stringify([scope.kind, scope.project]);
    case "taskSessions":
      return JSON.stringify([scope.kind, scope.task]);
    case "programsAndProjects":
      return JSON.stringify([scope.kind]);
    case "recentSessions":
      return JSON.stringify([scope.kind, scope.project, scope.n]);
    case "tasksPage":
      return JSON.stringify([
        scope.kind,
        scope.project,
        scope.cursor,
        scope.size,
      ]);
  }
}

export type HydrationRow =
  & {
    id: string;
    /** Owner/index evidence, never the time the page was assembled. */
    updatedAt: number;
    hash: string;
  }
  & (
    | {
      kind: "program";
      instance: string | null;
      value: { program: Program; entity?: EntityState };
    }
    | {
      kind: "project";
      instance: string | null;
      value: {
        project: ProjectRecord;
        summary?: ProjectSummary;
        membership?: ProgramMembership;
        /** Display only: live project-order frames still own controls. */
        displaySlot?: { id: string; rank: number; ordinal: number };
        entity?: EntityState;
      };
    }
    | {
      kind: "task";
      instance: string | null;
      value: { task: TaskRecord; entity?: EntityState };
    }
    | {
      kind: "session";
      /** Admitting instance, not the current placement at its directory. */
      instance: string;
      value: { session: IndexMetadata; entity?: EntityState };
    }
  );

/** Row identity within a server; null is reserved for server-global rows. */
export function hydrationRowKey(
  row: Pick<HydrationRow, "kind" | "instance" | "id">,
): string {
  return JSON.stringify([row.kind, row.instance, row.id]);
}

type HydrationTasksPage = Extract<HydrationScope, { kind: "tasksPage" }>;
type HydrationHeadCut = { inbox: InboxVersion; indexRevision: number };

export type HydrationPage =
  & {
    validator: string;
    /** Membership cut, not part of the validator or a shared-row deletion. */
    asOf: HydrationHeadCut & { summary: number };
    rows: HydrationRow[];
  }
  & (
    | { scope: HydrationTasksPage; nextCursor?: string }
    | { scope: Exclude<HydrationScope, HydrationTasksPage>; nextCursor?: never }
  );

/** Only summaries published after the page cut in its generation can win. */
export function hydrationSummaryIsAfterCut(
  summary: InboxVersion,
  cut: HydrationPage["asOf"],
): boolean {
  return summary.generation === cut.inbox.generation &&
    summary.revision > cut.summary;
}

/** A keyed Inbox projection attached to an authoritative negotiated head.
 * An omitted field is unconfirmed; null is positive evidence of absence. */
export interface HydrationHeadAncestors {
  asOf: HydrationHeadCut;
  program?: Extract<HydrationRow, { kind: "program" }> | null;
  project?: Extract<HydrationRow, { kind: "project" }>;
  task?: Extract<HydrationRow, { kind: "task" }> | null;
}

export interface HydrationCheckParams {
  scopes: { scope: HydrationScope; validator?: string }[];
}

/** Unconfirmed keeps cached rows. Gone proves removal of the scope owner. */
export type HydrationScopeResult =
  | { scope: HydrationScope; kind: "unchanged" | "unconfirmed" | "gone" }
  | { scope: HydrationScope; kind: "changed"; page: HydrationPage };

export interface HydrationCheckResult {
  /** Exactly one result per requested scope, in request order. */
  results: HydrationScopeResult[];
}

export interface HydrationRpcMethods {
  "hydration.check": {
    params: HydrationCheckParams;
    result: HydrationCheckResult;
  };
}

export const hydrationRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "hydration.check": {
    kind: "read",
    pending: "Checking saved sidebar data",
    presentation: "feature-owned",
  },
};

export type HydrationAttentionKind =
  | "permission"
  | "question"
  | "form"
  | "finished";

export interface HydrationAttentionFrame {
  t: "hydration.attention";
  sessions: { sessionID: string; kinds: HydrationAttentionKind[] }[];
}

export const MAX_HYDRATION_SCOPES: number = 50;

/** The core wire boundary translates this into its normal params rejection. */
export class HydrationParamsError extends Error {
  override name = "HydrationParamsError";
  readonly code = "params";
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HydrationParamsError("Expected hydration object");
  }
  return input as Record<string, unknown>;
}

function ownerKey(value: unknown, name: "project" | "task"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HydrationParamsError(`Expected ${name} key`);
  }
  return value;
}

function optionalText(
  value: unknown,
  name: "cursor" | "validator",
): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  throw new HydrationParamsError(`Expected ${name} string`);
}

function pageSize(value: unknown, name: "n" | "size"): number {
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 1 ||
    value > 500
  ) {
    throw new HydrationParamsError(
      `Expected ${name} whole number from 1 to 500`,
    );
  }
  return value;
}

export function parseHydrationScope(input: unknown): HydrationScope {
  const { kind, project, task, n, cursor, size } = object(input);
  switch (kind) {
    case "projectTasks":
      return { kind, project: ownerKey(project, "project") };
    case "taskSessions":
      return { kind, task: ownerKey(task, "task") };
    case "programsAndProjects":
      return { kind };
    case "recentSessions":
      return {
        kind,
        project: ownerKey(project, "project"),
        n: pageSize(n, "n"),
      };
    case "tasksPage": {
      const after = optionalText(cursor, "cursor");
      return {
        kind,
        project: ownerKey(project, "project"),
        ...(after === undefined ? {} : { cursor: after }),
        size: pageSize(size, "size"),
      };
    }
    default:
      throw new HydrationParamsError("Unknown hydration scope");
  }
}

function parseProbe(input: unknown): HydrationCheckParams["scopes"][number] {
  const probe = object(input);
  const scope = parseHydrationScope(probe.scope);
  const validator = optionalText(probe.validator, "validator");
  return validator === undefined ? { scope } : { scope, validator };
}

/** Validate wire syntax only; resolving owner keys and cursors is Inbox work. */
export function parseHydrationCheck(input: unknown): HydrationCheckParams {
  const { scopes } = object(input);
  if (!Array.isArray(scopes) || scopes.length > MAX_HYDRATION_SCOPES) {
    throw new HydrationParamsError(
      `Expected at most ${MAX_HYDRATION_SCOPES} scopes`,
    );
  }
  return { scopes: Array.from(scopes, parseProbe) };
}

/** Parse the optional field shared by hello and replacement view leases. */
export function parseAttentionWatermark(input: unknown): number | undefined {
  if (input === undefined) return;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) {
    throw new HydrationParamsError("Expected nonnegative Unix milliseconds");
  }
  return input;
}
