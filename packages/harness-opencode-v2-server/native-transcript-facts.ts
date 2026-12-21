// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type { Messages, NativeSession } from "./messages.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import {
  nativeFileIdentity,
  type NativeTranscriptSource,
  withNativeTranscriptDb,
} from "./native-transcript-position.ts";
import {
  liveTurnSelection,
  type TranscriptFacts,
  type TranscriptInput,
  TranscriptReads,
  type TranscriptSQL,
} from "./transcript-reads.ts";

export type TranscriptSessionIdentity = Pick<
  NativeSession,
  "id" | "projectID" | "location" | "agent" | "model" | "revert"
>;

export function readSqlTranscriptFacts(
  reader: TranscriptReads,
  readSql: TranscriptSQL,
  input: TranscriptInput,
  raw: TranscriptSessionIdentity,
  signal: AbortSignal,
): Promise<TranscriptFacts | undefined> {
  // The same session read that proves the source names the live selection.
  return reader.readSqlFacts(
    { ...input, live: input.live ?? liveTurnSelection(raw) },
    signal,
    readSql,
  );
}

export function proveTranscriptSession(
  db: Pick<DatabaseSync, "prepare">,
  raw: Pick<NativeSession, "id" | "projectID" | "location">,
): void {
  const required = {
    session_v2: ["id", "project_id", "directory"],
    session_message: [
      "id",
      "session_id",
      "type",
      "seq",
      "time_created",
      "data",
    ],
    session_part: [
      "message_id",
      "session_id",
      "ordinal",
      "type",
      "call_id",
      "data",
    ],
  };
  for (const [table, names] of Object.entries(required)) {
    const columns = new Set(
      db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name),
    );
    if (names.some((name) => !columns.has(name))) {
      throw new Error(`Incompatible V2 native ${table} schema`);
    }
  }
  const row = db.prepare(
    "SELECT directory,project_id FROM session_v2 WHERE id=?",
  ).get(raw.id);
  if (
    !row || row.directory !== raw.location.directory ||
    row.project_id !== raw.projectID
  ) {
    throw new Error("V2 database session identity differs from service");
  }
}

/** Use the registered native DB for sparse facts, with the existing API reader
 * as fallback when the mapping or exact session cannot be proven. */
export async function readNativeTranscriptFacts(
  source: NativeTranscriptSource,
  messages: Messages,
  input: TranscriptInput,
  lifetime: AbortSignal,
  lane: "foreground" | "background",
  observed?: NativeSession,
): Promise<TranscriptFacts> {
  const client = messages.client();
  const signal = AbortSignal.any([lifetime, client.signal]);
  const sessionID = ids.decode(input.sessionID);
  const raw = observed ?? await client.read(
    (api) => api.session.get({ sessionID }, { signal }),
    signal,
    lane === "background" ? "background" : "interactive",
  );
  if (raw.id !== sessionID) throw new Error("V2 transcript session changed");
  const service = `${client.service.endpoint.url}:${client.service.pid}`;
  let identity: string | undefined;
  const reader = new TranscriptReads(
    messages,
    () => undefined,
    undefined,
    () => identity ? `sql:${identity}:${service}` : `api:${service}`,
  );
  const readSQL: TranscriptSQL = (read) =>
    withNativeTranscriptDb(source, signal, function admitted(sql, path) {
      const current = nativeFileIdentity(path);
      if (identity) {
        if (identity !== current) {
          throw new Error("V2 transcript source changed");
        }
      } else {
        try {
          proveTranscriptSession(sql, raw);
        } catch {
          return;
        }
        identity = current;
      }
      const result = read(sql);
      if (nativeFileIdentity(path) !== identity) {
        throw new Error("V2 transcript source changed");
      }
      return result;
    }, function unavailable(error) {
      if (identity) throw error;
      return undefined;
    }, lane);
  const facts = await readSqlTranscriptFacts(
    reader,
    readSQL,
    input,
    raw,
    signal,
  );
  return facts ?? await reader.readScannedFacts(
    { ...input, live: input.live ?? liveTurnSelection(raw) },
    signal,
    identity ? `api:fallback:sql:${identity}:${service}` : `api:${service}`,
  );
}
