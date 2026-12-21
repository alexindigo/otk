// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, Files } from "@otk/contract";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { opencodeV2SessionID as ids } from "./ids.ts";

export interface NativeTranscriptSource {
  path: string;
  files: Files;
  admission?: Admission;
}

export function nativeFileIdentity(path: string): string {
  const { dev, ino, birthtime } = Deno.statSync(path);
  return `${dev}:${ino}:${birthtime?.getTime() ?? ""}`;
}

/** Native completeness witness, not an OTK publication clock. */
export interface NativeHead {
  id: string;
  seq?: number;
  updated?: number;
}

export interface NativePositionInput {
  sessionID: string;
  messageID?: string;
}

export interface NativeHeadInput extends NativePositionInput {
  cutoff?: string;
}

export async function withNativeFile<T>(
  source: NativeTranscriptSource,
  signal: AbortSignal,
  read: (path: string) => T,
  unavailable?: (error: unknown) => T,
  lane: "foreground" | "background" = "foreground",
): Promise<T> {
  signal.throwIfAborted();
  let path: string;
  try {
    ({ path } = await source.files.local({ path: source.path }, { signal }));
    if (!isAbsolute(path)) throw new Error("Expected a mapped native DB path");
  } catch (error) {
    signal.throwIfAborted();
    if (!unavailable) throw error;
    return unavailable(error);
  }
  signal.throwIfAborted();

  const lease = await source.admission?.acquire({ lane }, {
    signal,
  });
  try {
    signal.throwIfAborted();
    return read(path);
  } finally {
    lease?.release();
    signal.throwIfAborted();
  }
}

export function withNativeTranscriptDb<T>(
  source: NativeTranscriptSource,
  signal: AbortSignal,
  read: (sql: DatabaseSync, path: string) => T,
  unavailable?: (error: unknown) => T,
  lane: "foreground" | "background" = "foreground",
): Promise<T> {
  return withNativeFile(
    source,
    signal,
    function readFile(path) {
      let sql: DatabaseSync;
      try {
        sql = new DatabaseSync(path, { readOnly: true });
      } catch (error) {
        signal.throwIfAborted();
        if (!unavailable) throw error;
        return unavailable(error);
      }
      try {
        return read(sql, path);
      } finally {
        sql.close();
      }
    },
    unavailable,
    lane,
  );
}

/** One scalar probe of the host-mapped native DB, never a body or inventory read. */
export async function readNativeTranscriptPosition(
  source: NativeTranscriptSource,
  input: NativePositionInput,
  signal: AbortSignal,
): Promise<number | undefined> {
  signal.throwIfAborted();
  const sessionID = ids.decode(input.sessionID);
  return await withNativeTranscriptDb(source, signal, function position(sql) {
    return queryNativeTranscriptPosition(sql, { ...input, sessionID });
  });
}

/** Query with the decoded native session ID. */
export function queryNativeTranscriptPosition(
  sql: Pick<DatabaseSync, "prepare">,
  { sessionID, messageID }: NativePositionInput,
): number | undefined {
  const row = messageID === undefined
    ? sql.prepare(
      "SELECT seq FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 1",
    ).get(sessionID)
    : sql.prepare(
      "SELECT seq FROM session_message WHERE session_id=? AND id=?",
    ).get(sessionID, messageID);
  return row ? Number(row.seq) : undefined;
}

export async function readNativeTranscriptHead(
  source: NativeTranscriptSource,
  input: NativeHeadInput,
  signal: AbortSignal,
  diagnostic?: (error: unknown) => void,
): Promise<NativeHead | null> {
  signal.throwIfAborted();
  const sessionID = ids.decode(input.sessionID);
  return await withNativeTranscriptDb(source, signal, function head(sql) {
    return queryNativeTranscriptHead(sql, { ...input, sessionID });
  }, function unavailable(error) {
    // A missing mapping or DB permits API fallback; a failed SQL probe does not.
    diagnostic?.(error);
    return null;
  });
}

/** Query with the decoded native session ID. */
export function queryNativeTranscriptHead(
  sql: Pick<DatabaseSync, "prepare">,
  { sessionID: sid, cutoff, messageID }: NativeHeadInput,
): NativeHead | null {
  const hasUpdated = sql.prepare("PRAGMA table_info(session_message)").all()
    .some((column) => column.name === "time_updated");
  const columns = hasUpdated ? "id,seq,time_updated" : "id,seq";
  // The cutoff must exist in this session; NULL from the subquery matches no rows.
  const row = messageID !== undefined
    ? cutoff !== undefined
      ? sql.prepare(
        `SELECT ${columns} FROM session_message WHERE session_id=? AND id=? AND seq<(SELECT seq FROM session_message WHERE session_id=? AND id=?)`,
      ).get(sid, messageID, sid, cutoff)
      : sql.prepare(
        `SELECT ${columns} FROM session_message WHERE session_id=? AND id=?`,
      ).get(sid, messageID)
    : cutoff !== undefined
    ? sql.prepare(
      `SELECT ${columns} FROM session_message WHERE session_id=? AND seq<(SELECT seq FROM session_message WHERE session_id=? AND id=?) ORDER BY seq DESC LIMIT 1`,
    ).get(sid, sid, cutoff)
    : sql.prepare(
      `SELECT ${columns} FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 1`,
    ).get(sid);
  return row
    ? {
      id: String(row.id),
      seq: Number(row.seq),
      ...(hasUpdated && row.time_updated != null
        ? { updated: Number(row.time_updated) }
        : {}),
    }
    : null;
}
