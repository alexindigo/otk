// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type { NativeSessionMetadata as SessionMetadata } from "./session-metadata.ts";
import type { TerminalEvidence } from "./terminal-evidence.ts";
import type { Info, Session } from "./types.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";

/** Completion/error is terminal evidence; an unfinished latest call is not. */
export function terminalToken(info: Info): number {
  return info.role === "assistant" &&
      (info.error || !["tool-calls", "unknown"].includes(info.finish ?? ""))
    ? info.time.completed ?? (info.error ? info.time.created : 0)
    : 0;
}
const terminalClock =
  "CASE WHEN json_extract(m.data,'$.error') IS NOT NULL THEN coalesce(json_extract(m.data,'$.time.completed'),m.time_created) ELSE json_extract(m.data,'$.time.completed') END";
const terminalRows = (session: string) =>
  `FROM message m WHERE m.session_id=${session}.id AND json_valid(m.data) AND json_extract(m.data,'$.role')='assistant' AND (json_extract(m.data,'$.error') IS NOT NULL OR (json_extract(m.data,'$.time.completed')>0 AND coalesce(json_extract(m.data,'$.finish'),'') NOT IN ('tool-calls','unknown')))`;
const latest = (session: string, expression: string) =>
  `(SELECT ${expression} ${
    terminalRows(session)
  } ORDER BY m.time_created DESC,m.id DESC LIMIT 1)`;
export const terminalProjection = (session = "session") =>
  `${latest(session, terminalClock)} AS terminal`;
export function terminalFacts(info: Info): TerminalEvidence {
  const terminal = terminalToken(info);
  return terminal
    ? {
      terminal,
      runID: info.id,
      outcome: info.error
        ? info.error.name === "MessageAbortedError" ? "interrupted" : "failed"
        : "succeeded",
    }
    : {};
}
const outcomeProjection = (session: string) =>
  `${
    latest(
      session,
      "CASE WHEN json_extract(m.data,'$.error.name')='MessageAbortedError' THEN 'interrupted' WHEN json_extract(m.data,'$.error') IS NOT NULL THEN 'failed' ELSE 'succeeded' END",
    )
  } AS terminal_outcome`;

export function nativeMetadata(row: Record<string, unknown>): SessionMetadata {
  return {
    id: ids.encode(String(row.id)),
    ...(typeof row.task_create_marker === "string" && {
      taskCreateMarker: row.task_create_marker,
    }),
    ...(row.parent_id == null
      ? {}
      : { parentID: ids.encode(String(row.parent_id)) }),
    directory: String(row.directory),
    projectID: String(row.project_id),
    title: String(row.title),
    ...(row.agent == null ? {} : { agent: String(row.agent) }),
    timeCreated: Number(row.time_created),
    timeUpdated: Number(row.time_updated),
    archived: row.time_archived != null,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

/** Older V1 databases do not record an agent on the session. */
function sessionMetadataProjection(db: DatabaseSync): string {
  const columns = db.prepare("PRAGMA table_info(session)").all();
  const agent = columns.some((row) => row.name === "agent")
    ? "s.agent"
    : "NULL AS agent";
  const marker = columns.some((row) => row.name === "metadata")
    ? `json_extract(s.metadata,'$."otk.task-create"')`
    : "NULL";
  return `s.id,s.parent_id,s.directory,s.project_id,s.title,s.time_created,s.time_updated,s.time_archived,${agent},${marker} AS task_create_marker`;
}

export function sessionProjection(db: DatabaseSync): string {
  return `${sessionMetadataProjection(db)},${terminalProjection("s")}`;
}

/** Keyed native routing never requires catalog or message enumeration. */
export function lookupNativeMetadata(
  db: DatabaseSync,
  sessions: readonly string[],
): SessionMetadata[] {
  return db.prepare(
    `SELECT ${
      sessionMetadataProjection(db)
    } FROM session s JOIN json_each(?) wanted ON wanted.value=s.id ORDER BY s.id`,
  ).all(JSON.stringify(sessions.map(ids.decode))).map(nativeMetadata);
}

export function sessionSampleMatches(
  db: DatabaseSync,
  sample: readonly Pick<Session, "id" | "directory">[],
): boolean {
  if (!sample.length) return !db.prepare("SELECT 1 FROM session LIMIT 1").get();
  const find = db.prepare("SELECT 1 FROM session WHERE id=? AND directory=?");
  return sample.every(function reported(row) {
    return !!find.get(row.id, row.directory);
  });
}

/** Bounded positive terminal inventory, never bodies or unfinished candidates. */
export function terminalSessions(
  db: DatabaseSync,
  after: string,
  limit: number,
): SessionMetadata[] {
  return readTerminals(db, { after, limit });
}

/** Terminal-only demand never enumerates unrelated sessions. */
export function terminalSessionsFor(
  db: DatabaseSync,
  wanted: readonly string[],
): SessionMetadata[] {
  return wanted.length ? readTerminals(db, { wanted }) : [];
}

function readTerminals(
  db: DatabaseSync,
  scope: { after: string; limit: number } | { wanted: readonly string[] },
): SessionMetadata[] {
  const keyed = "wanted" in scope;
  const filter = keyed
    ? "s.id IN (SELECT value FROM json_each(?))"
    : "s.id > ?";
  const values = keyed
    ? [JSON.stringify(scope.wanted.map(ids.decode)), scope.wanted.length]
    : [scope.after ? ids.decode(scope.after) : "", scope.limit];
  return db.prepare(
    `SELECT selected.*, (SELECT count(*) FROM (SELECT 1 ${
      terminalRows("selected")
    }
       AND (${terminalClock})=selected.terminal LIMIT 2)) AS terminal_matches
     FROM (SELECT ${sessionProjection(db)},${outcomeProjection("s")},${
      latest("s", "m.id")
    } AS run_id FROM session s WHERE ${filter} AND ${
      latest("s", terminalClock)
    }>0 ORDER BY s.id LIMIT ?) selected`,
  ).all(...values).map((row) => ({
    ...nativeMetadata(row),
    activity: {
      terminal: Number(row.terminal),
      ...(typeof row.run_id === "string" && row.run_id
        ? {
          runID: row.run_id,
          legacyAcknowledgement: Number(row.terminal_matches) === 1
            ? { terminal: Number(row.terminal), runID: row.run_id }
            : null,
        }
        : {}),
      outcome: row.terminal_outcome as TerminalEvidence["outcome"],
      terminalOrigin: "historical",
    },
  }));
}
/** One native metadata projection, shared by standalone bootstrap and the worker. */
export function runningDirectories(
  db: DatabaseSync,
  since: number,
  sessions?: readonly string[],
): string[] {
  return db.prepare(`SELECT DISTINCT s.directory FROM session s
    JOIN message m ON m.id = (SELECT id FROM message WHERE session_id=s.id ORDER BY id DESC LIMIT 1)
    WHERE s.time_updated>=? ${
    sessions ? "AND s.id IN (SELECT value FROM json_each(?))" : ""
  } AND ((json_extract(m.data,'$.role')='assistant' AND json_extract(m.data,'$.time.completed') IS NULL) OR json_extract(m.data,'$.role')='user')`)
    .all(...(sessions ? [since, JSON.stringify(sessions)] : [since])).map((
      row,
    ) => String(row.directory));
}
