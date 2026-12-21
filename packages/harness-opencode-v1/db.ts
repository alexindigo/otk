// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { UsageCallFact } from "@otk/contract";
import type { AttachmentPolicy } from "./native-policies.ts";
import type { HistoryEntry } from "./history-types.ts";
import { DatabaseSync } from "node:sqlite";
import { cachedStatements } from "./sqlite-statements.ts";
import type { NativeMessage } from "./messages.ts";
import type { Info, RawPart, Session } from "./types.ts";
import type { NativeSessionMetadata } from "./session-metadata.ts";
import { reportedNumber, reportedTokens } from "./usage-values.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import {
  lookupNativeMetadata,
  runningDirectories,
  sessionSampleMatches,
  terminalSessions,
} from "./db-hints.ts";
import { readMessageClock } from "./message-clock.ts";
import { nativeFileIdentity } from "./native-file-identity.ts";
import { HistoryReader } from "./history.ts";
import { DigestNativeDb } from "./digest-db.ts";
import type {
  DigestBoundary,
  TranscriptMetadata,
} from "./transcript-metadata.ts";
/** Never creates or writes the harness database; schema checks name query columns. */
export class BootstrapDb {
  #connection?: DatabaseSync | null;
  #identity?: string;
  constructor(
    readonly file: string,
    readonly diagnostic: (
      level: "warn",
      message: string,
      cause?: unknown,
    ) => void = () => {},
    options?: { deferOpen: true },
  ) {
    if (!options?.deferOpen) this.open();
  }

  get #db(): DatabaseSync | null {
    this.open();
    return this.#connection ?? null;
  }
  /** The adapter opens only after startup is admitted; direct readers open eagerly. */
  open(): void {
    if (this.#connection !== undefined) return;
    try {
      this.#identity = nativeFileIdentity(this.file);
      const db = this.#connection = cachedStatements(
        new DatabaseSync(this.file, { readOnly: true }),
      );
      const required = {
        session: ["id", "directory", "time_updated"],
        message: ["id", "session_id", "data"],
      };
      for (const [table, names] of Object.entries(required)) {
        const columns = new Set(
          db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name),
        );
        const missing = names.filter((name) => !columns.has(name));
        if (missing.length) {
          throw new Error(`${table}: missing ${missing.join(", ")}`);
        }
      }
    } catch (e) {
      this.close();
      this.diagnostic("warn", "harness db: using API fallback", e);
    }
  }
  get routingReadable(): boolean {
    if (!this.#db) return false;
    try {
      return nativeFileIdentity(this.file) === this.#identity;
    } catch {
      return false;
    }
  }

  /** Use the current native file only when it contains the acquired page. */
  transcriptMetadata(
    id: string,
    turns: readonly string[],
    cutoff: string | undefined,
    boundary: DigestBoundary | undefined,
  ): TranscriptMetadata | undefined {
    const db = this.#db;
    if (!db || !this.routingReadable) return;
    try {
      db.exec("BEGIN");
      try {
        const session = ids.decode(id);
        if (!db.prepare("SELECT 1 FROM session WHERE id=?").get(session)) {
          return;
        }
        if (boundary) {
          const row = db.prepare(
            "SELECT json_extract(data, '$.time.created') AS created FROM message WHERE session_id=? AND id=? AND json_valid(data)",
          ).get(session, boundary.messageID);
          if (row?.created !== boundary.created) return;
        }
        const metadata = DigestNativeDb.readTranscriptMetadata(
          db,
          id,
          turns,
          cutoff,
        );
        if (this.routingReadable) return metadata;
      } finally {
        db.exec("ROLLBACK");
      }
    } catch {
      // The native service remains the fallback for an unavailable file.
    }
  }

  routingMetadata(
    ids: readonly string[],
    sample: readonly Pick<Session, "id" | "directory">[],
  ): ReturnType<typeof lookupNativeMetadata> | undefined {
    const db = this.#db;
    if (!db || !this.routingReadable) return;
    try {
      db.exec("BEGIN");
      try {
        if (!sessionSampleMatches(db, sample)) return;
        const entries = lookupNativeMetadata(db, ids);
        if (this.routingReadable) return entries;
      } finally {
        db.exec("ROLLBACK");
      }
    } catch {
      // The keyed API can still prove routing when the native file is unusable.
    }
  }
  /** A held native session is a point witness for the existing read-only file. */
  messageClock(
    id: string,
    message: string,
    directory: string,
  ): ReturnType<typeof readMessageClock> | undefined {
    const db = this.#db;
    if (!db) return;
    try {
      if (nativeFileIdentity(this.file) !== this.#identity) return;
      if (
        !db.prepare("SELECT 1 FROM session WHERE id=? AND directory=?").get(
          ids.decode(id),
          directory,
        )
      ) return;
      const clock = readMessageClock(db, id, message);
      if (nativeFileIdentity(this.file) === this.#identity) return clock;
    } catch {
      // The stock point read remains available if the file or scalar query is unavailable.
    }
  }
  /** Candidate endpoints, qualified by the adapter's current native status. */
  terminals(
    after: string,
    limit: number,
  ): NativeSessionMetadata[] {
    if (!this.#db) return [];
    try {
      return terminalSessions(this.#db, after, limit);
    } catch (error) {
      this.diagnostic(
        "warn",
        "harness db: terminal evidence unavailable",
        error,
      );
      return [];
    }
  }
  /** Undefined means hints are unavailable; an empty list is authoritative. */
  possiblyRunningDirectories(since: number): string[] | undefined {
    if (!this.#db) return;
    try {
      return runningDirectories(this.#db, since);
    } catch (error) {
      this.diagnostic("warn", "harness db: using API fallback", error);
      return;
    }
  }
  async activityCandidates(
    since: number,
    rows: number,
    signal: AbortSignal,
  ): Promise<string[] | undefined> {
    if (!this.#db) return;
    try {
      const directories = new Set<string>();
      let after = "";
      for (;;) {
        signal.throwIfAborted();
        const page = this.#db.prepare(
          "SELECT id FROM session WHERE id>? ORDER BY id LIMIT ?",
        ).all(after, rows).map((row) => String(row.id));
        if (!page.length) return [...directories];
        for (const directory of runningDirectories(this.#db, since, page)) {
          directories.add(directory);
        }
        after = page.at(-1)!;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } catch (error) {
      signal.throwIfAborted();
      this.diagnostic(
        "warn",
        "harness db: activity authority unavailable",
        error,
      );
      return;
    }
  }
  /** Undefined = unavailable; null = no following native message. */
  nextMessageID(id: string, through: string): string | null | undefined {
    id = ids.decode(id);
    if (!this.#db) return;
    try {
      const row = this.#db.prepare(
        "SELECT id FROM message WHERE session_id = ? AND id > ? ORDER BY id LIMIT 1",
      ).get(id, through);
      return row ? String(row.id) : null;
    } catch {
      return;
    }
  }
  /** Native-order stage membership, scalar IDs only, no prompt/body projection. */
  revertedMessageIDs(id: string, cutoff: string): string[] | undefined {
    id = ids.decode(id);
    if (!this.#db) return;
    try {
      const result: string[] = [];
      let after = "";
      for (;;) {
        const page = this.#db.prepare(
          "SELECT id FROM message WHERE session_id=? AND id>=? AND id>? ORDER BY id LIMIT 100",
        ).all(id, cutoff, after).map((row) => String(row.id));
        result.push(...page);
        if (page.length < 100) return result;
        after = page.at(-1)!;
      }
    } catch {
      return;
    }
  }
  /** Read the staged identities and usable prompt from the same proven source. */
  revertEvidence(
    session: Pick<Session, "id" | "directory" | "time">,
    boundary: string,
    policy: Pick<AttachmentPolicy, "maxrefs" | "maxbytes">,
    signal: AbortSignal,
  ): { messageIDs: string[]; prompt?: HistoryEntry } | undefined {
    signal.throwIfAborted();
    const db = this.#db;
    if (!db) return;
    const nativeDb = db;
    function currentDatabase() {
      return nativeDb;
    }
    db.exec("BEGIN");
    try {
      if (!this.#revertFileMatches(db, session)) return;
      const id = ids.encode(session.id);
      const messageIDs = this.revertedMessageIDs(id, boundary);
      if (!messageIDs?.includes(boundary)) return;
      const reader = new HistoryReader(
        currentDatabase,
        policy,
        undefined,
        this.diagnostic,
      );
      const [prompt] = reader.entries(
        [{ sessionID: id, messageID: boundary }],
        signal,
      );
      if (this.#revertFileMatches(db, session)) return { messageIDs, prompt };
    } finally {
      // Release the read snapshot without writing native data.
      db.exec("ROLLBACK");
    }
  }
  /** A stage's native creation clock positions its first bounded body page. */
  revertBoundaryCreated(
    session: Pick<Session, "id" | "directory" | "time">,
    boundary: string,
  ): number | undefined {
    const db = this.#db;
    if (!db || !this.#revertFileMatches(db, session)) return;
    try {
      const row = db.prepare(
        "SELECT json_extract(data,'$.time.created') AS created FROM message WHERE session_id=? AND id=? AND json_valid(data)",
      ).get(session.id, boundary);
      const created = row?.created;
      if (
        typeof created === "number" && Number.isFinite(created) &&
        this.#revertFileMatches(db, session)
      ) return created;
    } catch {
      // The exact native message remains available for the cursor fallback.
    }
  }
  #revertFileMatches(
    db: DatabaseSync,
    session: Pick<Session, "id" | "directory" | "time">,
  ): boolean {
    try {
      return nativeFileIdentity(this.file) === this.#identity &&
        !!db.prepare(
          "SELECT 1 FROM session WHERE id=? AND directory=? AND time_created=?",
        ).get(session.id, session.directory, session.time.created);
    } catch {
      return false;
    }
  }
  /** Bounded, metadata-only projections; never hydrate child text/tool output. */
  taskMessages(id: string): Iterable<NativeMessage> | undefined {
    id = ids.decode(id);
    if (!this.#db) return;
    try {
      const messages = this.#db.prepare(`
        SELECT id, json_extract(data, '$.role') AS role,
          json_extract(data, '$.time.created') AS created,
          json_extract(data, '$.time.completed') AS completed
        FROM message WHERE session_id = ? AND id > ? ORDER BY id LIMIT 100
      `);
      const tools = this.#db.prepare(`
        SELECT p.id, p.message_id, json_extract(p.data, '$.tool') AS tool,
          json_extract(p.data, '$.state.status') AS status,
          json_extract(p.data, '$.state.title') AS title,
          json_extract(p.data, '$.state.time.start') AS start,
          json_extract(m.data, '$.time.created') AS created
        FROM part p JOIN message m ON m.id = p.message_id
        WHERE p.session_id = ? AND m.session_id = ? AND p.id > ? AND json_extract(p.data, '$.type') = 'tool'
        ORDER BY p.id LIMIT 100
      `);
      return (function* () {
        let after = "";
        while (true) {
          const rows = messages.all(id, after);
          if (!rows.length) break;
          for (const row of rows) {
            yield {
              info: {
                id: String(row.id),
                sessionID: id,
                agent: "",
                role: row.role as Info["role"],
                time: {
                  created: Number(row.created),
                  ...(row.completed === null
                    ? {}
                    : { completed: Number(row.completed) }),
                },
              },
              parts: [],
            };
          }
          after = String(rows.at(-1)!.id);
        }
        after = "";
        while (true) {
          const rows = tools.all(id, id, after);
          if (!rows.length) break;
          for (const row of rows) {
            yield {
              info: {
                id: String(row.message_id),
                sessionID: id,
                agent: "",
                role: "assistant" as const,
                time: { created: Number(row.created) },
              },
              parts: [{
                id: String(row.id),
                messageID: String(row.message_id),
                sessionID: id,
                type: "tool",
                tool: String(row.tool),
                state: {
                  status: row.status as NonNullable<RawPart["state"]>["status"],
                  input: {},
                  ...(row.title === null ? {} : { title: String(row.title) }),
                  ...(row.start === null
                    ? {}
                    : { time: { start: Number(row.start) } }),
                },
              }],
            };
          }
          after = String(rows.at(-1)!.id);
        }
      })();
    } catch {
      // Older/incompatible schemas keep the bounded stock-API route available.
      return;
    }
  }
  /** Bounded usage headers and existing tool labels; never bodies/inputs/output. */
  usageMessages(
    id: string,
    turnID: string,
    signal?: AbortSignal,
  ): Iterable<UsageCallFact> | undefined {
    id = ids.decode(id);
    if (!this.#db) return;
    try {
      const query = this.#db.prepare(`SELECT id,
        json_extract(data, '$.providerID') AS provider,
        json_extract(data, '$.modelID') AS model,
        json_extract(data, '$.tokens') AS tokens,
        json_extract(data, '$.cost') AS cost,
        json_extract(data, '$.time.created') AS created,
        json_extract(data, '$.time.completed') AS completed
        FROM message WHERE session_id = ? AND id > ?
        AND coalesce(json_extract(data, '$.parentID'),id) = ?
        AND json_extract(data, '$.role') = 'assistant' ORDER BY id LIMIT 100`);
      const tools = this.#db.prepare(`SELECT p.id,p.message_id,
        json_extract(p.data, '$.tool') AS name,
        json_extract(p.data, '$.state.title') AS summary
        FROM part p JOIN json_each(?) wanted ON wanted.value=p.message_id
        WHERE p.session_id = ? AND p.id > ?
        AND json_extract(p.data, '$.type') = 'tool' ORDER BY p.id LIMIT 100`);
      return (function* () {
        let after = "";
        while (true) {
          signal?.throwIfAborted();
          const rows = query.all(id, after, turnID);
          if (!rows.length) break;
          const labels = new Map<string, NonNullable<UsageCallFact["tools"]>>();
          let partAfter = "";
          for (;;) {
            signal?.throwIfAborted();
            const parts = tools.all(
              JSON.stringify(rows.map((row) => row.id)),
              id,
              partAfter,
            );
            if (!parts.length) break;
            for (const part of parts) {
              const key = String(part.message_id);
              let items = labels.get(key);
              if (!items) labels.set(key, items = []);
              items.push({
                id: String(part.id),
                name: String(part.name),
                ...(part.summary == null
                  ? {}
                  : { summary: String(part.summary) }),
              });
            }
            partAfter = String(parts.at(-1)!.id);
          }
          for (const row of rows) {
            yield {
              id: String(row.id),
              model: {
                provider: String(row.provider),
                model: String(row.model),
              },
              tokens: reportedTokens(
                row.tokens == null ? undefined : parseJson(String(row.tokens)),
              ),
              cost: reportedNumber(row.cost, false) ?? undefined,
              completed: row.completed != null,
              time: {
                start: Number(row.created),
                ...(row.completed == null
                  ? {}
                  : { end: Number(row.completed) }),
              },
              tools: labels.get(String(row.id)) ?? [],
            };
          }
          after = String(rows.at(-1)!.id);
        }
      })();
    } catch {
      return;
    }
  }
  close(): void {
    this.#connection?.close();
    this.#connection = null;
  }
}
