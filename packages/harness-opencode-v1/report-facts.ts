// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityFact,
  NativeProjectListResult,
  PromptPartFact,
  RequestFact,
  SessionFact,
  SessionID,
  TerminalEvidenceFact,
} from "@otk/contract";
import type { terminalFacts } from "./db-hints.ts";
import type { mapIndex, mapPermission, mapSession } from "./map.ts";
import type { mapQuestion } from "./questions.ts";
import type { OpencodeV1Adapter } from "./adapter.ts";

type ProjectSeeds = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<NonNullable<OpencodeV1Adapter["digest"]>["projects"]>
    >
  >
>["projects"];
type TerminalEvidence = ReturnType<typeof terminalFacts>;
type SessionMetadata = ReturnType<typeof mapIndex>;
type ContentSession = ReturnType<typeof mapSession>;
type PermissionRequest = ReturnType<typeof mapPermission>;
type QuestionRequest = ReturnType<typeof mapQuestion>;

export function terminalFact(
  evidence?: TerminalEvidence,
): TerminalEvidenceFact | undefined {
  if (!evidence?.terminal) return;
  return {
    terminal: evidence.terminal,
    runID: evidence.runID,
    outcome: evidence.outcome,
    origin: evidence.terminalOrigin,
    observedLive: evidence.terminalObservedLive,
    acknowledgement: evidence.legacyAcknowledgement,
    failure: evidence.terminalFailure,
  };
}

export function sessionFact(row: SessionMetadata): SessionFact {
  const id = row.id as SessionID;
  const activityOnly = row.timeCreated === 0 && !row.title && !row.projectID;
  const evidence = row.activity;
  const failure = row.attention.errorState;
  const withdrawn: NonNullable<ActivityFact["withdrawn"]> = [];
  if (evidence && "completion" in evidence && !evidence.completion) {
    withdrawn.push("completion");
  }
  if (evidence && "delivered" in evidence && !evidence.delivered) {
    withdrawn.push("delivered");
  }
  return {
    id,
    ...(!activityOnly
      ? {
        parentID: row.parentID as SessionID | undefined,
        nativeProject: row.projectID,
        title: row.title,
        created: row.timeCreated,
        archived: row.archived,
      }
      : {}),
    workspace: { kind: "directory", path: row.directory },
    updated: row.timeUpdated || undefined,
    checkoutRoot: row.checkoutRoot,
    agent: row.agent,
    activityAuthority: row.activityAuthority,
    retry: row.retry,
    error: row.attention.error,
    ...(failure
      ? {
        failure,
        ...(!failure.observations.length && !failure.currentRequestID
          ? { cleared: ["failure"] }
          : {}),
      }
      : {}),
    activity: {
      session: id,
      state: row.status === "retry" ? "retrying" : row.status,
      work: evidence?.work,
      terminal: terminalFact(evidence),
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
    },
  };
}

export function sessionReadFact(row: ContentSession): SessionFact {
  const revert = row.revert;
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
    failure: row.errorState,
    selection: row.selection,
    revert: revert && {
      ...revert,
      prompt: revert.prompt && {
        ...revert.prompt,
        parts: revert.prompt.parts.map(historyPartFact),
      },
    },
    revertCommitted: row.revertCommitted,
  };
}

function historyPartFact(
  part: NonNullable<
    NonNullable<ContentSession["revert"]>["prompt"]
  >["parts"][number],
): PromptPartFact {
  if (part.kind !== "file" || part.source !== "path") return part;
  const { range, ...file } = part;
  if (!range) return file;
  return range.end === undefined
    ? { ...file, from: range.start }
    : { ...file, range: { start: range.start, end: range.end } };
}

export function permissionFact(
  value: PermissionRequest,
  fresh: boolean,
): RequestFact {
  const { sessionID: _session, kind, options, ...request } = value;
  return {
    ...request,
    kind: "permission",
    fresh,
    permissionKind: kind,
    options: [...options],
  };
}

export function questionFact(
  value: QuestionRequest,
  fresh: boolean,
): RequestFact {
  const { sessionID: _session, ...request } = value;
  return { ...request, kind: "question", fresh };
}

export function projectFacts(
  seeds: Readonly<ProjectSeeds>,
): NativeProjectListResult {
  const projects = new Map<
    string,
    NativeProjectListResult["projects"][number]
  >();
  const directories: NativeProjectListResult["directories"] = [];
  for (const seed of seeds) {
    const owners = new Set(
      seed.identities?.map(function owner(fact) {
        return fact.repoID;
      }),
    );
    if (seed.presentation) {
      const id = seed.presentation.id;
      projects.set(id, {
        ...seed.presentation,
        ...seed.nativeProject,
        directories: [...projects.get(id)?.directories ?? [], seed.directory],
      });
      owners.add(id);
    }
    directories.push({
      directory: seed.directory,
      owners: [...owners],
      ...(seed.sessionCount === null || seed.authority !== "current"
        ? { sessions: 0, populationUnknown: true }
        : { sessions: seed.sessionCount }),
      updated: seed.lastActivity ?? undefined,
      identity: seed.identities?.map(function identity(fact) {
        const { source, repoID, canonicalRoot, recordedRoot, inventory } = fact;
        return { source, repoID, canonicalRoot, recordedRoot, inventory };
      }),
    });
  }
  return { projects: [...projects.values()], directories };
}
