// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeMetadata } from "./native-metadata.ts";
import type { NativeSessionView } from "./session-view.ts";
import { latestTerminal, type TerminalEvidence } from "./terminal-evidence.ts";
import type {
  ActivityFact,
  SessionFact,
  SessionFailureFact,
  SessionID,
} from "@otk/contract";
import type { OpenCodeClient } from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { sessionRecency } from "./recency.ts";
import { recordedCheckout } from "./project-topology.ts";
import { terminalFailure } from "./request-failure.ts";
import { hasFailureEvidence } from "./session-errors.ts";
export type NativeSession =
  & Awaited<
    ReturnType<OpenCodeClient["session"]["get"]>
  >
  & {
    activity?: number;
    terminal?: number;
    terminalError?: unknown;
    runID?: string;
    legacyAcknowledgement?: TerminalEvidence["legacyAcknowledgement"];
  };
export type SessionFacts = Pick<
  NativeSession,
  | "id"
  | "location"
  | "projectID"
  | "title"
  | "metadata"
  | "agent"
  | "parentID"
  | "time"
  | "outcome"
  | "activity"
  | "terminal"
  | "terminalError"
  | "runID"
  | "legacyAcknowledgement"
  | "subpath"
>;
export function millis(value: unknown): number {
  return typeof value === "number"
    ? value
    : typeof value === "string"
    ? Date.parse(value)
    : 0;
}
/** Durable execution and shell endpoints are evidence, never work ownership. */
export function terminalEvidence(
  idle: unknown,
  outcome: unknown,
  shell?: number,
): number | undefined {
  const end = ["succeeded", "failed", "interrupted"].includes(String(outcome))
    ? millis(idle)
    : 0;
  return Math.max(
    Number.isFinite(end) && end > 0 ? end : 0,
    typeof shell === "number" && Number.isFinite(shell) && shell > 0
      ? shell
      : 0,
  ) || undefined;
}
export function session(raw: SessionFacts): NativeSessionView {
  return {
    id: ids.encode(raw.id),
    directory: raw.location.directory,
    projectID: raw.projectID,
    title: raw.title ?? "Untitled session",
    ...(raw.parentID ? { parentID: ids.encode(raw.parentID) } : {}),
    time: {
      created: millis(raw.time.created),
      updated: sessionRecency(raw.time, raw.activity),
    },
    archived: !!raw.time.archived,
  };
}
export function terminalFacts(
  idle: unknown,
  outcome: unknown,
  shell?: number,
  runID?: string,
  proof?: TerminalEvidence["legacyAcknowledgement"],
): TerminalEvidence {
  const end = terminalEvidence(idle, outcome);
  return latestTerminal(
    end
      ? {
        terminal: end,
        outcome: outcome as TerminalEvidence["outcome"],
        terminalOrigin: "historical",
        ...(runID ? { runID } : {}),
        ...(proof !== undefined ? { legacyAcknowledgement: proof } : {}),
      }
      : undefined,
    shell ? { terminal: shell, terminalOrigin: "historical" } : undefined,
  );
}
/** Scalar acquisition cannot certify activity or erase live attention. */
export function metadata(raw: SessionFacts): NativeMetadata {
  const mapped = session(raw);
  const creationKey = raw.metadata?.["otk.task-create"];
  // A top-level user shell can contribute its own completion history. A
  // helper terminal is the model execution covered by a parent's receipt.
  const terminal = terminalFacts(
    raw.time.idle,
    raw.outcome,
    raw.parentID ? undefined : raw.terminal,
    raw.parentID ? raw.runID : undefined,
    raw.parentID ? raw.legacyAcknowledgement : undefined,
  );
  const failure =
    terminal.outcome === "failed" && terminal.terminal === millis(raw.time.idle)
      ? terminalFailure(
        raw.terminalError,
        mapped.id,
        terminal.terminal,
        mapped.title,
      )
      : undefined;
  return {
    id: mapped.id,
    directory: mapped.directory,
    projectID: mapped.projectID,
    ...(!raw.parentID && typeof creationKey === "string"
      ? { taskCreateMarker: creationKey }
      : {}),
    ...(recordedCheckout(mapped.directory, raw.subpath) === undefined
      ? {}
      : { checkoutRoot: recordedCheckout(mapped.directory, raw.subpath) }),
    title: mapped.title,
    ...(raw.agent ? { agent: raw.agent } : {}),
    parentID: mapped.parentID,
    archived: mapped.archived,
    timeCreated: mapped.time.created,
    timeUpdated: mapped.time.updated,
    status: "idle",
    activityAuthority: "unknown",
    activity: {
      ...terminal,
      ...(failure ? { terminalFailure: failure } : {}),
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

export interface V2MetadataProjection {
  readonly authority?: NativeMetadata["activityAuthority"];
  readonly preserveStaleStatus?: boolean;
  readonly includeEmptyCompletion?: boolean;
  readonly errors?: SessionFailureFact;
  readonly errorMessage?: string;
  readonly terminal?: TerminalEvidence;
  readonly completion?: NonNullable<NativeMetadata["activity"]>["completion"];
  readonly work?: NonNullable<NativeMetadata["activity"]>["work"];
}

/** Single V2 metadata/work/error projection shared by #upsert and #hydrateSession. */
export function projectV2Metadata(
  entry: NativeMetadata,
  previous: NativeMetadata | undefined,
  projection: V2MetadataProjection,
): NativeMetadata {
  const authority = projection.authority ?? entry.activityAuthority;
  const stalePrevious = projection.preserveStaleStatus &&
    authority === "stale" && previous;
  const terminal = latestTerminal(
    projection.terminal,
    latestTerminal(previous?.activity, entry.activity),
  );
  const realFailure = hasFailureEvidence(projection.errors)
    ? projection.errors
    : undefined;
  const attention = {
    ...entry.attention,
    ...(realFailure
      ? {
        errorState: realFailure,
        error: projection.errorMessage,
      }
      : {}),
  };
  if (realFailure && projection.errorMessage === undefined) {
    delete attention.error;
  }
  return {
    ...entry,
    timeUpdated: Math.max(entry.timeUpdated, previous?.timeUpdated ?? 0),
    status: stalePrevious ? previous.status : entry.status,
    retry: stalePrevious ? previous.retry : entry.retry,
    activityAuthority: authority,
    activity: {
      ...terminal,
      ...(projection.includeEmptyCompletion ||
          projection.completion !== undefined
        ? { completion: projection.completion }
        : {}),
      ...(projection.work === undefined ? {} : { work: projection.work }),
    },
    attention,
  };
}

/** Adapter-native scalars and evidence only, never admitted attention counts. */
export function reportedSession(row: NativeMetadata): SessionFact {
  const id = row.id as SessionID;
  const evidence = row.activity;
  const failure = row.attention.errorState;
  const withdrawn: NonNullable<ActivityFact["withdrawn"]> = [];
  if (evidence && "completion" in evidence && !evidence.completion) {
    withdrawn.push("completion");
  }
  if (evidence && "delivered" in evidence && !evidence.delivered) {
    withdrawn.push("delivered");
  }
  const activity: ActivityFact = {
    session: id,
    state: row.status === "retry" ? "retrying" : row.status,
    ...(evidence?.work ? { work: evidence.work } : {}),
    ...(evidence?.terminal
      ? {
        terminal: {
          terminal: evidence.terminal,
          runID: evidence.runID,
          outcome: evidence.outcome,
          origin: evidence.terminalOrigin,
          observedLive: evidence.terminalObservedLive,
          acknowledgement: evidence.legacyAcknowledgement,
          failure: evidence.terminalFailure,
        },
      }
      : {}),
    ...(evidence?.completion
      ? {
        completion: {
          ...evidence.completion,
          pending: [...evidence.completion.pending],
          continuation: evidence.completion.continuation &&
            [...evidence.completion.continuation],
        },
      }
      : {}),
    ...(evidence?.delivered
      ? {
        delivered: {
          ...evidence.delivered,
          parentID: evidence.delivered.parentID as SessionID,
        },
      }
      : {}),
    ...(withdrawn.length ? { withdrawn } : {}),
  };
  return {
    id,
    parentID: row.parentID as SessionID | undefined,
    workspace: { kind: "directory", path: row.directory },
    nativeProject: row.projectID,
    ...(row.taskCreateMarker === undefined
      ? {}
      : { creationKey: row.taskCreateMarker }),
    title: row.title,
    created: row.timeCreated,
    updated: row.timeUpdated,
    archived: row.archived,
    checkoutRoot: row.checkoutRoot,
    agent: row.agent,
    activityAuthority: row.activityAuthority,
    retry: row.retry,
    error: row.attention.error,
    ...(failure
      ? {
        failure: structuredClone(failure),
        ...(!failure.observations.length && !failure.currentRequestID
          ? { cleared: ["failure"] }
          : {}),
      }
      : {}),
    activity,
  };
}

/** True when a durable parent-delivery receipt already covers this child's terminal. */
export function deliveryCoversTerminal(
  parentID: string | undefined,
  terminal: Pick<TerminalEvidence, "terminal" | "runID"> | undefined,
  delivered: NonNullable<NativeMetadata["activity"]>["delivered"] | undefined,
): boolean {
  if (!parentID || !terminal?.terminal || !delivered) return false;
  return delivered.parentID === parentID &&
    delivered.receipt.length > 0 &&
    Number.isSafeInteger(delivered.terminal) &&
    delivered.terminal === terminal.terminal &&
    (terminal.runID || delivered.runID
      ? !!delivered.runID && delivered.runID === terminal.runID
      : true);
}

/** Project an acquired native session onto the contract's keyed result. */
export function reportedSessionRead(row: NativeSessionView): SessionFact {
  return {
    id: row.id as SessionID,
    parentID: row.parentID as SessionID | undefined,
    workspace: { kind: "directory", path: row.directory },
    nativeProject: row.projectID,
    title: row.title,
    created: row.time.created,
    updated: row.time.updated,
    archived: row.archived,
    error: row.error,
  };
}

/** Same native acquisition as the content read, with its safe structured evidence. */
export function reportedSessionDetails(
  row: Omit<NativeSessionView, "revert"> & Pick<SessionFact, "revert">,
  evidence: NativeMetadata,
): SessionFact {
  return {
    ...reportedSession({
      ...evidence,
      attention: {
        ...evidence.attention,
        error: row.error,
        errorState: row.errorState,
      },
    }),
    ...(row.selection ? { selection: row.selection } : {}),
    ...(row.revert ? { revert: row.revert } : {}),
    ...(row.revertCommitted ? { revertCommitted: row.revertCommitted } : {}),
  };
}
