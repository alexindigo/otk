// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission, Files } from "@otk/contract";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { opencodeV2SessionID as ids } from "./ids.ts";

/** One scalar probe of the host-mapped native DB, never a body or inventory read. */
export async function readNativeTranscriptPosition(
  source: { path: string; files: Files; admission?: Admission },
  input: { sessionID: string; messageID?: string },
  signal: AbortSignal,
): Promise<number | undefined> {
  signal.throwIfAborted();
  const sid = ids.decode(input.sessionID);
  const { path } = await source.files.local({ path: source.path }, { signal });
  signal.throwIfAborted();
  if (!isAbsolute(path)) throw new Error("Expected a mapped native DB path");

  const lease = await source.admission?.acquire({ lane: "foreground" }, {
    signal,
  });
  let seq: number | undefined;
  try {
    signal.throwIfAborted();
    const sql = new DatabaseSync(path, { readOnly: true });
    try {
      const row = input.messageID === undefined
        ? sql.prepare(
          "SELECT seq FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 1",
        ).get(sid)
        : sql.prepare(
          "SELECT seq FROM session_message WHERE session_id=? AND id=?",
        ).get(sid, input.messageID);
      seq = row ? Number(row.seq) : undefined;
    } finally {
      sql.close();
    }
  } finally {
    lease?.release();
  }
  signal.throwIfAborted();
  return seq;
}
