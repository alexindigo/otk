// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentSession,
  type CreatedSessionReceipt,
  isSessionID,
  type PromptReceipt,
  type RequestReceipts,
  type SubmissionReceipt,
} from "@otk/protocol";
import { mappedReceipt, metadataReceipt } from "../requests/policies.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { SessionTarget } from "../ws/registry.ts";
import { claimProvenSession, foreignSession } from "../index/ownership.ts";

/** Existing targets and legacy receipts aren't new ownership witnesses. */
export function requireSessionSource(
  ctx: SessionTarget,
  ...ids: (string | undefined)[]
): void {
  const scope = ctx.sessionAdmission;
  if (scope && (!scope.active() || ids.some((id) => id && !scope.allows(id)))) {
    foreignSession();
  }
}

/** Admit the native result before any receipt or activation can publish it. */
export async function admitCreated(
  ctx: Pick<SessionTarget, "sessionAdmission" | "executionOwner">,
  session: ContentSession,
): Promise<ContentSession> {
  const scope = ctx.sessionAdmission;
  if (
    scope && !await claimProvenSession(scope, session.id, session.parentID)
  ) {
    foreignSession();
  }
  if (ctx.executionOwner) {
    await scope?.recordPlacement?.(session.id, ctx.executionOwner);
  }
  if (scope && !scope.active()) foreignSession();
  const placement = scope?.placement?.(session.id);
  return scope && placement
    ? {
      ...session,
      owner: scope.instanceID,
      ownerKind: placement.kind,
      ownerSource: placement.source,
    }
    : session;
}

export function parseCreatedSession(value: unknown): CreatedSessionReceipt {
  const row = object(value);
  const id = text(row, "id")!;
  if (
    !isSessionID(id) || typeof row.archived !== "boolean" ||
    typeof row.title !== "string" || typeof row.projectID !== "string" ||
    !Number.isSafeInteger(row.timeCreated) ||
    !Number.isSafeInteger(row.timeUpdated) ||
    Number(row.timeCreated) < 0 || Number(row.timeUpdated) < 0 ||
    row.parentID !== undefined && !isSessionID(row.parentID)
  ) throw new TypeError("Invalid session metadata receipt");
  return {
    id,
    directory: text(row, "directory")!,
    title: row.title,
    projectID: row.projectID,
    archived: row.archived,
    timeCreated: Number(row.timeCreated),
    timeUpdated: Number(row.timeUpdated),
    ...(row.parentID === undefined ? {} : { parentID: String(row.parentID) }),
  };
}
export const encodeCreatedSession = (
  value: ContentSession,
): CreatedSessionReceipt => ({
  id: value.id,
  directory: value.directory,
  title: value.title,
  projectID: value.projectID,
  archived: value.archived,
  timeCreated: value.time.created,
  timeUpdated: value.time.updated,
  ...(value.parentID ? { parentID: value.parentID } : {}),
});
export const decodeCreatedSession = (
  value: CreatedSessionReceipt,
): ContentSession => ({
  id: value.id,
  directory: value.directory,
  title: value.title,
  projectID: value.projectID,
  archived: value.archived,
  time: { created: value.timeCreated, updated: value.timeUpdated },
  ...(value.parentID ? { parentID: value.parentID } : {}),
});
export const createdReceipt = mappedReceipt(
  "session-created",
  parseCreatedSession,
  encodeCreatedSession,
  decodeCreatedSession,
);
export const renamedReceipt = mappedReceipt(
  "session-renamed",
  parseCreatedSession,
  encodeCreatedSession,
  decodeCreatedSession,
);
export const archivedReceipt = mappedReceipt(
  "session-archived",
  parseCreatedSession,
  encodeCreatedSession,
  decodeCreatedSession,
);
export const skillReceipt = metadataReceipt(
  "command-skill-activated",
  (value) => {
    const row = object(value), id = sessionID(row)!;
    if (!isSessionID(id)) throw new TypeError("Invalid skill receipt");
    return { sessionID: id, skillID: text(row, "skillID")! };
  },
);
export const selectionReceipt = metadataReceipt(
  "session-selection",
  (value) => {
    const row = object(value), id = sessionID(row)!;
    if (!isSessionID(id)) throw new TypeError("Invalid selection receipt");
    const model = row.model === undefined ? undefined : object(row.model);
    return {
      sessionID: id,
      ...(row.agent === undefined ? {} : { agent: text(row, "agent")! }),
      ...(row.variant === undefined ? {} : { variant: text(row, "variant")! }),
      ...(model
        ? {
          model: {
            provider: text(model, "provider")!,
            model: text(model, "model")!,
          },
        }
        : {}),
    };
  },
);
export const renameIntent = metadataReceipt(
  "session-rename-intent",
  (value) => {
    const row = object(value), id = sessionID(row)!;
    if (!isSessionID(id)) throw new TypeError("Invalid rename witness");
    return { sessionID: id, title: text(row, "title")! };
  },
);
function boundary(
  value: unknown,
): RequestReceipts["session-boundary"] {
  const row = object(value), id = sessionID(row)!;
  if (
    !isSessionID(id) ||
    row.messageID !== null && typeof row.messageID !== "string" ||
    row.mode !== undefined &&
      !["messages", "code", "restore"].includes(String(row.mode)) ||
    row.after !== undefined &&
      (!Number.isSafeInteger(row.after) || Number(row.after) < 0)
  ) throw new TypeError("Invalid boundary receipt");
  return {
    sessionID: id,
    messageID: row.messageID as string | null,
    ...(row.mode === undefined
      ? {}
      : { mode: row.mode as "messages" | "code" | "restore" }),
    ...(row.after === undefined ? {} : { after: Number(row.after) }),
  };
}
export const boundaryReceipt = metadataReceipt("session-boundary", boundary);
export const promptSelectionReceipt = metadataReceipt(
  "prompt-selection",
  (value) => {
    const row = object(value), id = sessionID(row)!;
    const result: RequestReceipts["prompt-selection"] = { sessionID: id };
    if (row.agent !== undefined) result.agent = text(row, "agent")!;
    if (row.variant !== undefined) result.variant = text(row, "variant")!;
    if (row.model !== undefined) {
      const model = object(row.model);
      result.model = {
        provider: text(model, "provider")!,
        model: text(model, "model")!,
      };
    }
    return result;
  },
);
export const sentPromptReceipt = mappedReceipt<
  "prompt-sent",
  PromptReceipt | null
>(
  "prompt-sent",
  (value) => {
    const row = object(value);
    if (row.completed !== true) throw new TypeError("Invalid prompt receipt");
    if (row.submission === undefined) return { completed: true };
    const submission = object(row.submission);
    if (
      submission.state !== "accepted" && submission.state !== "queued" &&
      submission.state !== "started"
    ) {
      throw new TypeError("Invalid prompt admission state");
    }
    return {
      completed: true,
      submission: {
        messageID: text(submission, "messageID")!,
        state: submission.state,
        ...(submission.delivery === "queue" || submission.delivery === "steer"
          ? { delivery: submission.delivery }
          : {}),
      },
    };
  },
  (submission) => ({ completed: true, ...(submission ? { submission } : {}) }),
  (receipt) => receipt.submission ?? null,
);
/** Old completions remain readable, but never fabricate a correlated message. */
export function submissionReceipt(kind: "shell-settled" | "command-settled") {
  const parseSubmission = (value: unknown): SubmissionReceipt => {
    const row = object(value);
    if (row.state === "unconfirmed") {
      return { state: "unconfirmed", reason: text(row, "reason")! };
    }
    if (
      row.state !== "accepted" && row.state !== "queued" &&
      row.state !== "started"
    ) {
      throw new TypeError("Invalid submission receipt state");
    }
    return { messageID: text(row, "messageID")!, state: row.state };
  };
  return mappedReceipt<typeof kind, SubmissionReceipt>(
    kind,
    (value) => {
      const row = object(value);
      if (row.completed !== true) {
        throw new TypeError("Invalid submission receipt");
      }
      return {
        completed: true,
        ...(row.submission === undefined
          ? {}
          : { submission: parseSubmission(row.submission) }),
      };
    },
    (submission) => ({
      completed: true,
      submission: parseSubmission(submission),
    }),
    (receipt) =>
      receipt.submission ?? {
        state: "unconfirmed",
        reason:
          "The operation finished, but its message could not be confirmed.",
      },
  );
}
export const boundaryIntent = metadataReceipt(
  "session-boundary-intent",
  boundary,
);
type CompletionKind = {
  [K in keyof RequestReceipts]: RequestReceipts[K] extends { completed: true }
    ? K
    : never;
}[keyof RequestReceipts];
export function completionReceipt<K extends CompletionKind>(kind: K) {
  const parse = (value: unknown): RequestReceipts[K] => {
    if (object(value).completed !== true) {
      throw new TypeError("Invalid completion receipt");
    }
    return { completed: true } as RequestReceipts[K];
  };
  return mappedReceipt<K, null>(
    kind,
    parse,
    () => parse({ completed: true }),
    () => null,
  );
}
