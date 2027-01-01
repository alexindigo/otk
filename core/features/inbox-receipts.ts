// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CreatedSessionApproval,
  ProjectRecord,
  TaskRecord,
} from "@otk/protocol";
import { isSessionID } from "@otk/protocol";
import { object, sessionID, text } from "../ws/params.ts";
import { mappedReceipt, metadataReceipt } from "../requests/policies.ts";
import type { RpcResult } from "@otk/protocol";
import {
  decodeCreatedSession,
  encodeCreatedSession,
  parseCreatedSession,
} from "./session-receipts.ts";

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError("Invalid metadata number");
  }
  return value;
}
function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) || !value.every((item) => typeof item === "string")
  ) {
    throw new TypeError("Invalid metadata strings");
  }
  return [...value];
}
function task(value: unknown): TaskRecord {
  const row = object(value), sessions = strings(row.sessions);
  if (!sessions.every(isSessionID)) {
    throw new TypeError("Invalid session references");
  }
  return {
    id: text(row, "id")!,
    directory: text(row, "directory")!,
    name: text(row, "name")!,
    order: number(row.order),
    sessions,
    ...(row.closeRevision === undefined
      ? {}
      : { closeRevision: number(row.closeRevision) }),
    ...(row.closed === true ? { closed: true } : {}),
    ...(row.reopenSession === undefined ? {} : {
      reopenSession: sessionID({ sessionID: row.reopenSession })!,
    }),
  };
}
function project(value: unknown): ProjectRecord {
  const row = object(value);
  if (typeof row.added !== "boolean" || typeof row.inactive !== "boolean") {
    throw new TypeError("Invalid project metadata");
  }
  if (
    row.policy !== undefined &&
    row.policy !== "active" &&
    row.policy !== "inactive"
  ) {
    throw new TypeError("Invalid project policy");
  }
  return {
    directory: text(row, "directory")!,
    added: row.added,
    inactive: row.inactive,
    lastVisit: number(row.lastVisit),
    ...(row.inactiveAt === undefined
      ? {}
      : { inactiveAt: number(row.inactiveAt) }),
    ...(row.policy === undefined ? {} : { policy: row.policy }),
  };
}
export const taskReceipt = metadataReceipt("task", task);
export const pendingTaskCreate = metadataReceipt(
  "task-create-pending",
  (value) => {
    const row = object(value), key = text(row, "key")!;
    if (
      row.kind === "identity"
        ? !isSessionID(key)
        : row.kind !== "marker" || !/^[0-9a-f-]{36}$/.test(key)
    ) {
      throw new TypeError("Invalid task create correlation");
    }
    if (
      row.permissionAuto !== undefined &&
      typeof row.permissionAuto !== "boolean"
    ) {
      throw new TypeError("Invalid initial session approval");
    }
    return {
      kind: row.kind as "identity" | "marker",
      key,
      directory: text(row, "directory")!,
      ...(row.name === undefined ? {} : { name: text(row, "name")! }),
      ...(row.permissionAuto === undefined
        ? {}
        : { permissionAuto: row.permissionAuto }),
      ...(row.confirmed
        ? { confirmed: parseCreatedSession(row.confirmed) }
        : {}),
    };
  },
);
function creationApproval(value: unknown): CreatedSessionApproval {
  const { selected, effective, projectEnabled } = object(value);
  if (
    (selected !== null && typeof selected !== "boolean") ||
    (projectEnabled !== null && typeof projectEnabled !== "boolean") ||
    effective !== (selected ?? projectEnabled ?? false)
  ) throw new TypeError("Invalid session approval receipt");
  return { selected, effective, projectEnabled };
}
export const placedTaskCreate = mappedReceipt<
  "task-session-created",
  RpcResult<"tasks.createSession">
>(
  "task-session-created",
  (value) => {
    const row = object(value);
    return {
      task: task(row.task),
      session: parseCreatedSession(row.session),
      ...(row.approval === undefined
        ? {}
        : { approval: creationApproval(row.approval) }),
    };
  },
  ({ session, ...value }) => ({
    ...value,
    session: encodeCreatedSession(session),
  }),
  ({ session, ...value }) => ({
    ...value,
    session: decodeCreatedSession(session),
  }),
);
export const movedTaskReceipt = metadataReceipt(
  "task-move",
  (value) => value === null ? null : task(value),
);
export const tasksReceipt = metadataReceipt("tasks", (value) => {
  if (!Array.isArray(value)) throw new TypeError("Invalid task metadata");
  return value.map(task);
});
export const closedReceipt = metadataReceipt("task-closed", (value) => {
  const row = object(value);
  if (row.closed !== true) throw new TypeError("Invalid close receipt");
  return { taskID: text(row, "taskID")!, closed: true };
});
export const projectReceipt = metadataReceipt("project", (value) => {
  const saved = project(value);
  const id = text(object(value), "otkProjectID", true);
  return id === undefined ? saved : { ...saved, otkProjectID: id };
});
export const projectSessionReceipt = metadataReceipt(
  "project-session",
  (value) => {
    const row = object(value), id = sessionID(row)!;
    if (!isSessionID(id)) {
      throw new TypeError(
        "Invalid project session receipt",
      );
    }
    return { ...project(value), sessionID: id };
  },
);
export const visitReceipt = metadataReceipt(
  "project-visit",
  (value) => value === null ? null : project(value),
);
export const templatesReceipt = metadataReceipt("project-templates", strings);
export const seenReceipt = metadataReceipt("session-seen", number);
export const openedReceipt = metadataReceipt("session-opened", (value) => {
  if (typeof value !== "boolean") throw new TypeError("Invalid open receipt");
  return value;
});
export const acknowledgeReceipt = metadataReceipt(
  "session-acknowledge",
  (value) => {
    const row = object(value);
    if (!Array.isArray(row.sessions)) {
      throw new TypeError("Invalid acknowledgement receipt");
    }
    return {
      ...(row.closed === undefined ? {} : {
        closed: strings(row.closed).map((session) =>
          sessionID({ sessionID: session })!
        ),
      }),
      sessions: row.sessions.map((value) => {
        const row = object(value), terminal = number(row.terminal);
        if (!Number.isSafeInteger(terminal)) {
          throw new TypeError("Invalid terminal in acknowledgement receipt");
        }
        const runID = text(row, "runID", true);
        return {
          sessionID: sessionID(row)!,
          terminal,
          ...(runID ? { runID } : {}),
        };
      }),
    };
  },
);
