// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { NativeMetadata } from "./native-metadata.ts";
import type { TerminalEvidence } from "./terminal-evidence.ts";
import type { SessionListInput } from "./session-lists.ts";
import { DatabaseSync } from "node:sqlite";
import type { SessionID, SessionIdentityFact } from "@otk/contract";
import { cachedStatements } from "./sqlite-statements.ts";
import type { ProjectSeed } from "./project-facts.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { type SessionFacts, terminalFacts } from "./metadata.ts";
import {
  isQualifyingIdleMessage,
  qualifyingIdleBodySql,
  qualifyingIdlePredicateSql,
  sessionRecencySql,
} from "./recency.ts";
import { recordedCheckout } from "./project-topology.ts";
import { terminalFailure } from "./request-failure.ts";

export { isQualifyingIdleMessage, qualifyingIdlePredicateSql };

const required = {
  project: ["id", "worktree"],
  session_v2: [
    "id",
    "project_id",
    "directory",
    "parent_id",
    "time_created",
    "time_updated",
  ],
};

/** Detect whether a table has a non-partial index starting with the given column prefix. */
export function hasIndexPrefix(
  db: Pick<DatabaseSync, "prepare">,
  table: string,
  prefix: readonly string[],
): boolean {
  const indexes = db.prepare(
    `PRAGMA index_list("${table.replaceAll('"', '""')}")`,
  )
    .all();
  for (const index of indexes) {
    if (Number(index.partial) === 1 || typeof index.name !== "string") continue;
    const cols = db.prepare(
      `PRAGMA index_info("${index.name.replaceAll('"', '""')}")`,
    ).all().map((row) => String(row.name));
    if (
      cols.length >= prefix.length &&
      prefix.every((name, i) => cols[i] === name)
    ) return true;
  }
  return false;
}

/** Narrow non-idle root candidates before probing session_message for shell terminals. */
export function shellRootCandidateSql(options: {
  legacySessions: boolean;
  eventSequences: boolean;
}): string {
  const guards = ["s.parent_id IS NULL"];
  if (options.legacySessions) {
    guards.push(
      "NOT EXISTS(SELECT 1 FROM session old WHERE old.id=s.id AND old.time_created=s.time_created AND old.directory=s.directory)",
    );
  }
  if (options.eventSequences) {
    guards.push(
      "EXISTS(SELECT 1 FROM event_sequence es WHERE es.aggregate_id=s.id AND es.seq>1)",
    );
  }
  return guards.join(" AND ");
}

/** Prefer a (session_id, time_created) index when present so idle lookups seek one timestamp. */
export function idleMessagePredicateSql(
  hasMessageTimeIndex: boolean,
  timeExpr = "s.time_idle",
): string {
  return hasMessageTimeIndex
    ? `FROM session_message m WHERE m.session_id=s.id AND m.time_created=${timeExpr} AND +m.type='idle'`
    : `FROM session_message m WHERE m.session_id=s.id AND m.type='idle' AND m.time_created=${timeExpr}`;
}

/** Materialize the bounded directory slice first so sessionRecencySql runs once per row, not O(P x N). */
export function projectSeedsPageSql(
  columns: ReadonlySet<string>,
  messageClocks: boolean,
  scoped: boolean,
): string {
  const path = columns.has("path") ? "s.path" : "NULL AS path";
  const groupPath = columns.has("path") ? ",s.path" : "";
  return `WITH page AS MATERIALIZED (` +
    `SELECT DISTINCT directory FROM session_v2 WHERE directory>? ` +
    (scoped ? "AND directory=? " : "") +
    `ORDER BY directory LIMIT ?` +
    `) ` +
    `SELECT directory,` +
    `CASE WHEN COUNT(DISTINCT project_id)=1 THEN MIN(project_id) END AS project_id,` +
    `json_group_array(json_object('projectID',project_id,'path',path)) AS owners,` +
    `SUM(count) AS count,MAX(latest) AS latest ` +
    `FROM (` +
    `SELECT s.project_id,s.directory,${path},COUNT(*) AS count,MAX(${
      sessionRecencySql(columns, messageClocks)
    }) AS latest FROM session_v2 s ` +
    `WHERE s.directory IN (SELECT directory FROM page) ` +
    `GROUP BY s.project_id,s.directory${groupPath}` +
    `) GROUP BY directory ORDER BY directory`;
}

/** Read-only native metadata owner; the application opens it in the digest worker.
 * Never creates or migrates native data. */
export class V2NativeDb {
  readonly db: DatabaseSync;
  readonly identity: string;
  readonly columns: Set<string>;
  readonly messageClocks: boolean;
  readonly messageIDs: boolean;
  readonly hasMessageTimeIndex: boolean;
  readonly legacySessions: boolean;
  readonly eventSequences: boolean;
  /** Whether the native `event` log can be read (stock opencode leaves it empty). */
  readonly eventLog: boolean;
  readonly worktreeColumns: Set<string>;
  constructor(
    readonly file: string,
    readonly observe?: (
      operation: string,
      sample?: { limit: number; rows: number },
    ) => void,
  ) {
    this.identity = this.fileIdentity();
    const db = this.db = cachedStatements(
      new DatabaseSync(file, { readOnly: true }),
    );
    try {
      for (const [table, names] of Object.entries(required)) {
        const columns = new Set(
          db.prepare(`PRAGMA table_info(${table})`).all().map((row) =>
            String(row.name)
          ),
        );
        if (names.some((name) => !columns.has(name))) {
          throw new Error(`Incompatible native ${table} schema`);
        }
      }
      this.columns = new Set(
        db.prepare("PRAGMA table_info(session_v2)").all().map((row) =>
          String(row.name)
        ),
      );
      const messages = new Set(
        db.prepare("PRAGMA table_info(session_message)").all().map((row) =>
          String(row.name)
        ),
      );
      this.messageClocks = ["session_id", "seq", "type", "time_created", "data"]
        .every((name) => messages.has(name));
      this.messageIDs = messages.has("id");
      this.hasMessageTimeIndex = this.messageClocks &&
        hasIndexPrefix(db, "session_message", ["session_id", "time_created"]);
      const legacy = new Set(
        db.prepare("PRAGMA table_info(session)").all().map((row) =>
          String(row.name)
        ),
      );
      this.legacySessions = ["id", "directory", "time_created"].every((name) =>
        legacy.has(name)
      );
      const sequences = new Set(
        db.prepare("PRAGMA table_info(event_sequence)").all().map((row) =>
          String(row.name)
        ),
      );
      this.eventSequences = ["aggregate_id", "seq"].every((name) =>
        sequences.has(name)
      );
      const events = new Set(
        db.prepare("PRAGMA table_info(event)").all().map((row) =>
          String(row.name)
        ),
      );
      this.eventLog = ["aggregate_id", "seq", "type", "data"].every((name) =>
        events.has(name)
      );
      this.worktreeColumns = new Set(
        db.prepare("PRAGMA table_info(worktree)").all().map((row) =>
          String(row.name)
        ),
      );
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /** Current durable sequence per native session ID; -1 without a row. */
  eventSequence(sessions: readonly string[]): Map<string, number> {
    const result = new Map(sessions.map((id) => [id, -1]));
    if (!this.eventSequences || !sessions.length) return result;
    this.observe?.("event-sequence");
    for (
      const row of this.db.prepare(
        "SELECT aggregate_id,seq FROM event_sequence WHERE aggregate_id IN (SELECT value FROM json_each(?))",
      ).all(JSON.stringify([...new Set(sessions)]))
    ) result.set(String(row.aggregate_id), Number(row.seq));
    return result;
  }
  /** Durable events of one native session after `after`, in order. */
  eventTail(
    session: string,
    after: number,
    limit: number,
  ): { seq: number; type: string; data: unknown }[] {
    if (!this.eventLog) return [];
    this.observe?.("event-tail");
    return this.db.prepare(
      "SELECT seq,type,CASE WHEN json_valid(data) THEN data ELSE 'null' END AS data FROM event WHERE aggregate_id=? AND seq>? ORDER BY seq LIMIT ?",
    ).all(session, after, limit).map((row) => ({
      seq: Number(row.seq),
      type: String(row.type),
      data: parseJson(String(row.data)),
    }));
  }
  fileIdentity(): string {
    const s = Deno.statSync(this.file);
    return `${s.dev}:${s.ino}:${s.birthtime?.getTime() ?? ""}`;
  }
  dataVersion(): number {
    return Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
  }
  prove(projects: readonly { id: string; canonical: string }[]): boolean {
    this.observe?.("project-proof");
    const rows = this.db.prepare("SELECT id,worktree FROM project")
      .all();
    const paths = new Map(rows.map((row) => [row.id, row.worktree]));
    return projects.length === rows.length && paths.size === rows.length &&
      projects.every(({ id, canonical }) =>
        paths.get(id) === canonical && paths.delete(id)
      );
  }
  #selectQuery(
    fromWhereOrderLimit: string,
    orderBy: string,
    includeTimeBusy = false,
  ): string {
    const idleRecords = this.messageClocks && this.columns.has("time_idle") &&
      this.columns.has("idle_outcome");
    const optionalCols = [
      this.columns.has("path") ? "s.path" : "NULL AS path",
      this.columns.has("agent") ? "s.agent" : "NULL AS agent",
      this.columns.has("title") ? "s.title" : "NULL AS title",
      this.columns.has("time_archived")
        ? "s.time_archived"
        : "NULL AS time_archived",
      this.columns.has("time_busy") ? "s.time_busy" : "NULL AS time_busy",
      this.columns.has("time_idle") ? "s.time_idle" : "NULL AS time_idle",
      this.columns.has("idle_outcome")
        ? "s.idle_outcome"
        : "NULL AS idle_outcome",
    ].join(",");
    const baseSelect =
      `SELECT s.id,s.parent_id,s.directory,s.project_id,s.time_created,s.time_updated,${
        sessionRecencySql(this.columns, this.messageClocks)
      } AS activity_time,${optionalCols} FROM ${fromWhereOrderLimit}`;
    const shellTerminal = this.messageClocks
      ? "CASE WHEN r.parent_id IS NULL THEN coalesce((SELECT json_extract(m.data,'$.time.completed') FROM session_message m WHERE m.session_id=r.id AND m.type='shell' AND json_valid(m.data) AND json_extract(m.data,'$.time.completed')>0 ORDER BY m.seq DESC LIMIT 1),0) ELSE 0 END"
      : "0";
    const busyCol = includeTimeBusy ? "r.time_busy," : "";
    if (!idleRecords) {
      return `WITH base AS (${baseSelect}) SELECT r.id,r.parent_id,r.directory,r.project_id,r.time_created,r.time_updated,r.activity_time,r.path,r.agent,r.title,r.time_archived,${busyCol}r.time_idle,r.idle_outcome,${shellTerminal} AS terminal,NULL AS run_id,NULL AS terminal_matches,NULL AS terminal_error FROM base r ${orderBy}`;
    }
    const qualifyingIdle = qualifyingIdlePredicateSql("m");
    const qualifyingBody = qualifyingIdleBodySql("m");
    const idleAtScalar = idleMessagePredicateSql(
      this.hasMessageTimeIndex,
      "r.time_idle",
    ).replaceAll("s.id", "r.id");
    const idleAtEffective = idleMessagePredicateSql(
      this.hasMessageTimeIndex,
      "q.time_created",
    ).replaceAll("s.id", "r.id");
    const noIdleRows =
      "NOT EXISTS(SELECT 1 FROM session_message m WHERE m.session_id=r.id AND m.type='idle')";
    const effectiveSeqExpr =
      `CASE WHEN coalesce(r.time_idle,0)>0 THEN coalesce((SELECT m.seq ${idleAtScalar} AND ${qualifyingBody} AND json_extract(m.data,'$.outcome')=r.idle_outcome ORDER BY m.seq DESC LIMIT 1),(SELECT m.seq FROM session_message m WHERE m.session_id=r.id AND ${qualifyingIdle} ORDER BY m.seq DESC LIMIT 1)) END`;
    const runIDExpr = this.messageIDs
      ? "CASE WHEN r.parent_id IS NOT NULL AND r.effective_idle_seq IS NOT NULL THEN q.id END"
      : "NULL";
    const matchesExpr = this.messageIDs
      ? `CASE WHEN r.parent_id IS NOT NULL AND r.effective_idle_seq IS NOT NULL THEN (SELECT count(*) FROM (SELECT 1 ${idleAtEffective} AND ${qualifyingBody} LIMIT 2)) END`
      : "NULL";
    return `WITH base AS (${baseSelect}), resolved AS (SELECT r.*,${effectiveSeqExpr} AS effective_idle_seq FROM base r) SELECT r.id,r.parent_id,r.directory,r.project_id,r.time_created,r.time_updated,r.activity_time,r.path,r.agent,r.title,r.time_archived,${busyCol}CASE WHEN r.effective_idle_seq IS NOT NULL THEN q.time_created WHEN ${noIdleRows} THEN r.time_idle ELSE NULL END AS time_idle,CASE WHEN r.effective_idle_seq IS NOT NULL THEN json_extract(q.data,'$.outcome') WHEN ${noIdleRows} THEN r.idle_outcome ELSE NULL END AS idle_outcome,${shellTerminal} AS terminal,${runIDExpr} AS run_id,${matchesExpr} AS terminal_matches,CASE WHEN r.effective_idle_seq IS NOT NULL AND json_extract(q.data,'$.outcome')='failed' THEN json_object('type',json_extract(q.data,'$.error.type'),'message',json_extract(q.data,'$.error.message')) END AS terminal_error FROM resolved r LEFT JOIN session_message q ON q.session_id=r.id AND q.seq=r.effective_idle_seq ${orderBy}`;
  }
  #legacyAcknowledgement(
    row: Record<string, unknown>,
  ): TerminalEvidence["legacyAcknowledgement"] {
    if (typeof row.run_id !== "string" || !row.run_id) return;
    return row.terminal_matches === 1
      ? { terminal: Number(row.time_idle), runID: row.run_id }
      : null;
  }
  /** Optional saved topology, paged in this worker's already source-proven DB. */
  worktrees(
    projectID: string,
    after: string,
    limit: number,
  ): { directory: string; strategy?: string }[] | undefined {
    if (
      !["project_id", "directory"].every((name) =>
        this.worktreeColumns.has(name)
      )
    ) return;
    this.observe?.("worktree-inventory");
    const strategy = this.worktreeColumns.has("strategy")
      ? "strategy"
      : "NULL AS strategy";
    return this.db.prepare(
      `SELECT directory,${strategy} FROM worktree WHERE project_id=? AND directory>? ORDER BY directory LIMIT ?`,
    ).all(projectID, after, limit).map((row) => ({
      directory: String(row.directory),
      ...(typeof row.strategy === "string" ? { strategy: row.strategy } : {}),
    }));
  }
  #metadata(row: Record<string, unknown>): NativeMetadata {
    const terminal = terminalFacts(
      row.time_idle,
      row.idle_outcome,
      row.parent_id == null ? Number(row.terminal) : undefined,
      typeof row.run_id === "string" ? row.run_id : undefined,
      this.#legacyAcknowledgement(row),
    );
    const failure = terminal.outcome === "failed" &&
        terminal.terminal === Number(row.time_idle)
      ? terminalFailure(
        row.terminal_error == null
          ? undefined
          : parseJson(String(row.terminal_error)),
        ids.encode(String(row.id)),
        Number(row.time_idle),
        String(row.title ?? "Untitled session"),
      )
      : undefined;
    return {
      id: ids.encode(String(row.id)),
      directory: String(row.directory),
      projectID: String(row.project_id),
      ...(recordedCheckout(String(row.directory), row.path as string | null) ===
          undefined
        ? {}
        : {
          checkoutRoot: recordedCheckout(
            String(row.directory),
            row.path as string | null,
          ),
        }),
      ...(row.parent_id == null
        ? {}
        : { parentID: ids.encode(String(row.parent_id)) }),
      title: row.title == null ? "Untitled session" : String(row.title),
      ...(row.agent == null ? {} : { agent: String(row.agent) }),
      timeCreated: Number(row.time_created),
      timeUpdated: Number(row.activity_time),
      archived: row.time_archived != null,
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
  lookup(keys: readonly string[]): NativeMetadata[] {
    this.observe?.("identity");
    return this.db.prepare(
      this.#selectQuery(
        "session_v2 s JOIN json_each(?) wanted ON s.id=wanted.value ORDER BY s.id",
        "ORDER BY r.id",
      ),
    )
      .all(JSON.stringify([...new Set(keys.map(ids.decode))])).map((row) =>
        this.#metadata(row)
      );
  }
  /** Only proven finishes are startup supervision demand, never an idle catalog.
   * V2 session IDs are inverted-timestamp descending, so DESC visits parents before children. */
  terminals(after: string, limit: number): NativeMetadata[] {
    this.observe?.("supervision-terminals");
    return after
      ? this.#terminalRows(
        "session_v2 s",
        "s.id<?",
        [ids.decode(after)],
        limit,
      )
      : this.#terminalRows("session_v2 s", undefined, [], limit);
  }
  terminalsByID(keys: readonly string[]): NativeMetadata[] {
    this.observe?.("supervision-terminals-keyed");
    return this.#terminalRows(
      "json_each(?) wanted CROSS JOIN session_v2 s ON s.id=wanted.value",
      undefined,
      [JSON.stringify([...new Set(keys.map(ids.decode))])],
      keys.length,
    );
  }
  #terminalRows(
    source: string,
    keyset: string | undefined,
    parameters: readonly string[],
    limit: number,
  ): NativeMetadata[] {
    const hasIdle = this.columns.has("time_idle") &&
      this.columns.has("idle_outcome");
    if (!hasIdle && !this.messageClocks) return [];
    const idleQualified = hasIdle
      ? "(coalesce(s.time_idle,0)>0 AND coalesce(s.idle_outcome,'') IN ('succeeded','failed','interrupted'))"
      : "0";
    const shellCandidate = shellRootCandidateSql({
      legacySessions: this.legacySessions,
      eventSequences: this.eventSequences,
    });
    const shellQualified = this.messageClocks
      ? `(${shellCandidate} AND EXISTS(SELECT 1 FROM session_message m WHERE m.session_id=s.id AND m.type='shell' AND json_valid(m.data) AND json_extract(m.data,'$.time.completed')>0))`
      : "0";
    const whereClause = keyset
      ? `WHERE ${keyset} AND (${idleQualified} OR ${shellQualified})`
      : `WHERE (${idleQualified} OR ${shellQualified})`;
    const terminalExpr = this.messageClocks
      ? `CASE WHEN s.parent_id IS NULL THEN coalesce((SELECT json_extract(m.data,'$.time.completed') FROM session_message m WHERE m.session_id=s.id AND m.type='shell' AND json_valid(m.data) AND json_extract(m.data,'$.time.completed')>0 ORDER BY m.seq DESC LIMIT 1),0) ELSE 0 END`
      : "0";
    const idleRecords = this.messageClocks && hasIdle;
    const optionalCols = [
      this.columns.has("path") ? "s.path" : "NULL AS path",
      this.columns.has("agent") ? "s.agent" : "NULL AS agent",
      this.columns.has("title") ? "s.title" : "NULL AS title",
      this.columns.has("time_archived")
        ? "s.time_archived"
        : "NULL AS time_archived",
      this.columns.has("time_busy") ? "s.time_busy" : "NULL AS time_busy",
      this.columns.has("time_idle") ? "s.time_idle" : "NULL AS time_idle",
      this.columns.has("idle_outcome")
        ? "s.idle_outcome"
        : "NULL AS idle_outcome",
    ].join(",");
    let sql: string;
    if (!idleRecords) {
      const scalarClocks = [
        "coalesce(s.time_created,0)",
        this.columns.has("time_busy") ? "coalesce(s.time_busy,0)" : "0",
        this.columns.has("time_idle") ? "coalesce(s.time_idle,0)" : "0",
        "s.terminal",
      ].join(",");
      sql =
        `WITH qualified AS (SELECT s.id,s.parent_id,s.directory,s.project_id,s.time_created,s.time_updated,${optionalCols} FROM ${source} ${whereClause} ORDER BY s.id DESC LIMIT ?), enriched AS (SELECT s.*,${terminalExpr} AS terminal FROM qualified s) SELECT s.id,s.parent_id,s.directory,s.project_id,s.time_created,s.time_updated,max(${scalarClocks}) AS activity_time,s.path,s.agent,s.title,s.time_archived,s.time_idle,s.idle_outcome,s.terminal,NULL AS run_id,NULL AS terminal_matches,NULL AS terminal_error FROM enriched s ORDER BY s.id DESC`;
    } else {
      const qualifyingIdle = qualifyingIdlePredicateSql("m");
      const qualifyingBody = qualifyingIdleBodySql("m");
      const idleAtScalar = idleMessagePredicateSql(
        this.hasMessageTimeIndex,
        "s.time_idle",
      );
      const idleAtEffective = idleMessagePredicateSql(
        this.hasMessageTimeIndex,
        "q.time_created",
      ).replaceAll("s.id", "r.id");
      const noIdleRows =
        "NOT EXISTS(SELECT 1 FROM session_message m WHERE m.session_id=r.id AND m.type='idle')";
      const effectiveSeqExpr =
        `CASE WHEN coalesce(s.time_idle,0)>0 THEN coalesce((SELECT m.seq ${idleAtScalar} AND ${qualifyingBody} AND json_extract(m.data,'$.outcome')=s.idle_outcome ORDER BY m.seq DESC LIMIT 1),(SELECT m.seq FROM session_message m WHERE m.session_id=s.id AND ${qualifyingIdle} ORDER BY m.seq DESC LIMIT 1)) END`;
      const effectiveIdleExpr =
        `CASE WHEN r.effective_idle_seq IS NOT NULL THEN q.time_created WHEN ${noIdleRows} THEN r.time_idle ELSE NULL END`;
      const effectiveOutcomeExpr =
        `CASE WHEN r.effective_idle_seq IS NOT NULL THEN json_extract(q.data,'$.outcome') WHEN ${noIdleRows} THEN r.idle_outcome ELSE NULL END`;
      const scalarClocks = [
        "coalesce(r.time_created,0)",
        this.columns.has("time_busy") ? "coalesce(r.time_busy,0)" : "0",
        `coalesce(${effectiveIdleExpr},0)`,
        "r.terminal",
      ].join(",");
      const runIDExpr = this.messageIDs
        ? "CASE WHEN r.parent_id IS NOT NULL AND r.effective_idle_seq IS NOT NULL THEN q.id END"
        : "NULL";
      const matchesExpr = this.messageIDs
        ? `CASE WHEN r.parent_id IS NOT NULL AND r.effective_idle_seq IS NOT NULL THEN (SELECT count(*) FROM (SELECT 1 ${idleAtEffective} AND ${qualifyingBody} LIMIT 2)) END`
        : "NULL";
      const errorExpr =
        "CASE WHEN r.effective_idle_seq IS NOT NULL AND json_extract(q.data,'$.outcome')='failed' THEN json_object('type',json_extract(q.data,'$.error.type'),'message',json_extract(q.data,'$.error.message')) END";
      sql =
        `WITH qualified AS (SELECT s.id,s.parent_id,s.directory,s.project_id,s.time_created,s.time_updated,${optionalCols} FROM ${source} ${whereClause} ORDER BY s.id DESC LIMIT ?), enriched AS (SELECT s.*,${terminalExpr} AS terminal,${effectiveSeqExpr} AS effective_idle_seq FROM qualified s) SELECT r.id,r.parent_id,r.directory,r.project_id,r.time_created,r.time_updated,max(${scalarClocks}) AS activity_time,r.path,r.agent,r.title,r.time_archived,${effectiveIdleExpr} AS time_idle,${effectiveOutcomeExpr} AS idle_outcome,r.terminal,${runIDExpr} AS run_id,${matchesExpr} AS terminal_matches,${errorExpr} AS terminal_error FROM enriched r LEFT JOIN session_message q ON q.session_id=r.id AND q.seq=r.effective_idle_seq ORDER BY r.id DESC`;
    }
    return this.db.prepare(sql).all(...parameters, limit).map((row) =>
      this.#metadata(row)
    );
  }
  facts(keys: readonly string[]): SessionFacts[] {
    this.observe?.("session-facts");
    return this.db.prepare(
      this.#selectQuery(
        "session_v2 s JOIN json_each(?) wanted ON s.id=wanted.value ORDER BY s.id",
        "ORDER BY r.id",
        true,
      ),
    )
      .all(JSON.stringify([...new Set(keys.map(ids.decode))])).map((row) => {
        const proof = this.#legacyAcknowledgement(row);
        return {
          id: String(row.id),
          ...(typeof row.run_id === "string" ? { runID: row.run_id } : {}),
          ...(proof === undefined ? {} : { legacyAcknowledgement: proof }),
          projectID: String(row.project_id),
          activity: Number(row.activity_time),
          ...(Number(row.terminal) > 0
            ? { terminal: Number(row.terminal) }
            : {}),
          ...(row.terminal_error == null
            ? {}
            : { terminalError: parseJson(String(row.terminal_error)) }),
          location: { directory: String(row.directory) },
          ...(typeof row.path === "string" ? { subpath: row.path } : {}),
          ...(row.title == null ? {} : { title: String(row.title) }),
          ...(row.agent == null ? {} : { agent: String(row.agent) }),
          ...(row.parent_id == null ? {} : { parentID: String(row.parent_id) }),
          time: {
            created: Number(row.time_created),
            updated: Number(row.time_updated),
            ...(row.time_archived == null
              ? {}
              : { archived: Number(row.time_archived) }),
            ...(row.time_busy == null ? {} : { busy: Number(row.time_busy) }),
            ...(row.time_idle == null ? {} : { idle: Number(row.time_idle) }),
          },
          ...(["succeeded", "failed", "interrupted"].includes(
              String(row.idle_outcome),
            )
            ? { outcome: row.idle_outcome as SessionFacts["outcome"] }
            : {}),
        };
      });
  }
  identities(keys: readonly SessionID[]): SessionIdentityFact[] {
    this.observe?.("identities");
    const archived = this.columns.has("time_archived")
      ? ",s.time_archived"
      : ",NULL AS time_archived";
    return this.db.prepare(
      `SELECT s.id,s.directory,s.parent_id${archived} FROM session_v2 s JOIN json_each(?) wanted ON s.id=wanted.value ORDER BY s.id`,
    )
      .all(JSON.stringify([...new Set(keys.map(ids.decode))])).map((row) => ({
        id: ids.encode(String(row.id)) as SessionID,
        workspace: { kind: "directory", path: String(row.directory) },
        ...(row.parent_id == null
          ? {}
          : { parentID: ids.encode(String(row.parent_id)) as SessionID }),
      }));
  }
  projects(
    after: string,
    limit: number,
    directory?: string,
  ): (ProjectSeed & {
    projectID?: string;
    owners: { projectID: string; path: string | null }[];
  })[] {
    this.observe?.("project-seeds");
    return this.db.prepare(
      projectSeedsPageSql(
        this.columns,
        this.messageClocks,
        directory !== undefined,
      ),
    )
      .all(
        ...(directory === undefined
          ? [after, limit]
          : [after, directory, limit]),
      ).map((row) => ({
        ...(row.project_id == null
          ? {}
          : { projectID: String(row.project_id) }),
        directory: String(row.directory),
        owners: parseJson(String(row.owners)),
        hasSessions: true,
        sessionCount: Number(row.count),
        lastActivity: Number(row.latest),
        authority: "current" as const,
      }));
  }
  list(
    input: SessionListInput,
    before: { updated: number; id: string } | undefined,
    limit: number,
  ): NativeMetadata[] {
    // A parent identity is global, even when a child moved to another checkout.
    const filters = typeof input.parentID === "string" ? [] : ["s.directory=?"],
      values: (string | number | null)[] = typeof input.parentID === "string"
        ? []
        : [input.directory];
    if (input.parentID !== undefined) {
      filters.push("s.parent_id IS ?");
      values.push(input.parentID === null ? null : ids.decode(input.parentID));
    }
    if (input.query) {
      filters.push(
        this.columns.has("title")
          ? "instr(lower(s.title),lower(?))>0"
          : "0 AND ? IS NOT NULL",
      );
      values.push(input.query);
    }
    if (before) {
      filters.push(
        `(${sessionRecencySql(this.columns, this.messageClocks)},s.id)<(?,?)`,
      );
      values.push(before.updated, before.id);
    }
    const rows = this.db.prepare(
      this.#selectQuery(
        `session_v2 s WHERE ${filters.join(" AND ")} ORDER BY ${
          sessionRecencySql(this.columns, this.messageClocks)
        } DESC,s.id DESC LIMIT ?`,
        "ORDER BY r.activity_time DESC,r.id DESC",
      ),
    ).all(...values, limit).map((row) => this.#metadata(row));
    this.observe?.("session-list", { limit, rows: rows.length });
    return rows;
  }
  close(): void {
    this.db.close();
  }
  recent(
    directories: readonly string[],
    before: { updated: number; id: string } | undefined,
    limit: number,
  ): NativeMetadata[] {
    const rows = this.db.prepare(
      this.#selectQuery(
        `session_v2 s WHERE s.directory IN (SELECT value FROM json_each(?)) AND (? IS NULL OR (${
          sessionRecencySql(this.columns, this.messageClocks)
        },s.id)<(?,?)) ORDER BY ${
          sessionRecencySql(this.columns, this.messageClocks)
        } DESC,s.id DESC LIMIT ?`,
        "ORDER BY r.activity_time DESC,r.id DESC",
      ),
    ).all(
      JSON.stringify(directories),
      before?.updated ?? null,
      before?.updated ?? null,
      before?.id ?? null,
      limit,
    ).map((row) => this.#metadata(row));
    this.observe?.("session-discovery", { limit, rows: rows.length });
    return rows;
  }
  /** Legacy rows retained by native migration prove origin, not just an ID prefix. */
  upgrade(
    keys: readonly string[],
  ): string[] {
    const columns = new Set(
      this.db.prepare("PRAGMA table_info(session)").all().map((row) =>
        String(row.name)
      ),
    );
    if (
      ["id", "directory", "time_created"].some((name) => !columns.has(name))
    ) return [];
    this.observe?.("upgrade-proof");
    return this.db.prepare(
      "SELECT v.id FROM session_v2 v JOIN session old ON old.id=v.id AND old.time_created=v.time_created AND old.directory=v.directory JOIN json_each(?) wanted ON wanted.value=v.id ORDER BY v.id",
    )
      .all(JSON.stringify(keys)).map((row) => String(row.id));
  }
}
