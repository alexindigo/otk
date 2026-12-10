// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { key } from "./metadata.ts";
import { connectionReadQueries } from "./read-projections.ts";

export const requestsMigrations: FeatureMigrations = {
  feature: "requests",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/requests/001.sql", import.meta.url),
  }, {
    version: 2,
    sql: new URL("./migrations/requests/002.sql", import.meta.url),
  }, {
    version: 3,
    sql: new URL("./migrations/requests/003.sql", import.meta.url),
  }, {
    version: 4,
    sql: new URL("./migrations/requests/004.sql", import.meta.url),
  }],
};
export interface ReceiptKey {
  principal: string;
  client_id: string;
  intent_key: string;
}
export interface RequestRecord extends ReceiptKey {
  window_id: string;
  method: string;
  fingerprint: string;
  execution: "read" | "local" | "native" | "lease";
  state:
    | "queued"
    | "running"
    | "waiting"
    | "reconciling"
    | "succeeded"
    | "failed"
    | "released";
  seq: number;
  accepted_at: number;
  updated_at: number;
  retention_until: number;
  dispatched_at: number | null;
  owner_run: string | null;
  scope_session: string | null;
  scope_directory: string | null;
  scope_resource: string | null;
  scope_instance?: string | null;
  progress_code: string | null;
  progress_completed: number | null;
  progress_total: number | null;
  receipt_kind: string | null;
  receipt_json: string | null;
  error_code: string | null;
  error_retry: "same-intent" | "new-intent" | "none" | null;
  error_field: string | null;
  diagnostic_id: string | null;
  error_facts?: string | null;
  origin?: string | null;
}
const identity = ["principal", "client_id", "intent_key"] as const;
const admission = [
  ...identity,
  "window_id",
  "method",
  "fingerprint",
  "origin",
  "execution",
  "accepted_at",
  "retention_until",
] as const;
const mutable = [
  "state",
  "seq",
  "updated_at",
  "dispatched_at",
  "owner_run",
  "scope_session",
  "scope_directory",
  "scope_resource",
  "scope_instance",
  "progress_code",
  "progress_completed",
  "progress_total",
  "receipt_kind",
  "receipt_json",
  "error_code",
  "error_retry",
  "error_field",
  "diagnostic_id",
  "error_facts",
] as const;
export type RequestTransitionPatch = Partial<
  Pick<RequestRecord, Exclude<typeof mutable[number], "seq">>
>;
const columns = [...admission, ...mutable];
const predicate = "principal=? AND client_id=? AND intent_key=?";
const active = "state IN ('queued','running','waiting','reconciling')";
// Public failure facts already persist the effect verdict across restarts.
// A terminal failure of recovery is not necessarily a rejected native effect.
const witness = `(r.state='succeeded' OR (
  r.state='failed' AND r.dispatched_at IS NOT NULL AND
  CASE WHEN json_valid(r.error_facts) THEN json_extract(r.error_facts,'$.outcome') IS 'unknown' ELSE 0 END
))`;
const nullableText = [
  "owner_run",
  "scope_session",
  "scope_directory",
  "scope_resource",
  "progress_code",
  "receipt_kind",
  "error_code",
  "error_retry",
  "error_field",
  "diagnostic_id",
] as const;
function keys(value: ReceiptKey): string[] {
  return identity.map((name) => key(value[name]));
}
function integer(value: number, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError("Invalid request counter");
  }
}
function validate(record: RequestRecord): void {
  for (const name of Object.keys(record)) {
    if (!columns.includes(name as typeof columns[number])) {
      throw new TypeError("Unknown receipt field");
    }
  }
  for (const name of columns) {
    const value = record[name];
    if (value === undefined) throw new TypeError("Missing receipt field");
    if (typeof value === "number") integer(value);
    else if (value !== null && typeof value !== "string") {
      throw new TypeError("Invalid receipt scalar");
    }
  }
  keys(record);
  if (
    record.origin !== null &&
    !["composer", "palette", "api"].includes(record.origin!)
  ) {
    throw new TypeError("Invalid request origin");
  }
  for (const name of nullableText) {
    if (record[name] !== null) key(record[name]);
  }
  if (record.scope_instance != null) key(record.scope_instance);
  if (record.receipt_json !== null && typeof record.receipt_json !== "string") {
    throw new TypeError("Invalid receipt JSON");
  }
  for (const name of ["window_id", "method"] as const) key(record[name]);
  if (!/^[a-f0-9]{64}$/.test(record.fingerprint)) {
    throw new TypeError("Invalid request fingerprint");
  }
  if (!["read", "local", "native", "lease"].includes(record.execution)) {
    throw new TypeError("Invalid request execution");
  }
  if (
    ![
      "queued",
      "running",
      "waiting",
      "reconciling",
      "succeeded",
      "failed",
      "released",
    ].includes(record.state)
  ) throw new TypeError("Invalid request state");
  integer(record.seq, 1);
  for (
    const name of ["accepted_at", "updated_at", "retention_until"] as const
  ) integer(record[name]);
  for (
    const name of [
      "dispatched_at",
      "progress_completed",
      "progress_total",
    ] as const
  ) {
    if (record[name] !== null) integer(record[name]);
  }
  if (
    record.updated_at < record.accepted_at ||
    record.retention_until < record.accepted_at
  ) throw new TypeError("Invalid receipt clocks");
  if (
    record.error_retry !== null &&
    !["same-intent", "new-intent", "none"].includes(record.error_retry)
  ) throw new TypeError("Invalid request retry");
  if ((record.receipt_kind === null) !== (record.receipt_json === null)) {
    throw new TypeError("Incomplete receipt");
  }
  if (record.receipt_json !== null) JSON.parse(record.receipt_json);
}

/** Named receipt projections over either the acknowledged WAL reader or the
 * current writer transaction. No connection or transaction capability escapes. */
export function requestReadProjections(queries: StoreQueries): {
  windowInfo(id: string): { id: string; expires_at: number } | undefined;
  get(input: ReceiptKey): RequestRecord | undefined;
  inFlight(after: ReceiptKey | undefined, limit: number): RequestRecord[];
  taskCreateReservations(): string[];
  pendingTaskCreate(
    instance: string,
    directory: string,
    kind: string,
    key: string,
  ): boolean;
  activeCount(principal: string, durableOnly?: boolean): number;
  superseded(record: RequestRecord): boolean;
} {
  return {
    /** Durable admission order, including equal millisecond clocks. */
    superseded(record: RequestRecord): boolean {
      return !!queries.get(
        `SELECT 1 FROM request_receipts r WHERE principal=? AND scope_session IS ? AND scope_resource IS ? AND (? IS NULL OR scope_instance IS ?) AND (${active} OR ${witness}) AND rowid>(SELECT rowid FROM request_receipts WHERE ${predicate}) LIMIT 1`,
        record.principal,
        record.scope_session,
        record.scope_resource,
        record.scope_instance ?? null,
        record.scope_instance ?? null,
        ...keys(record),
      );
    },
    windowInfo(id: string): { id: string; expires_at: number } | undefined {
      return queries.get(
        "SELECT id,expires_at FROM request_windows WHERE id=?",
        key(id),
      ) as { id: string; expires_at: number } | undefined;
    },
    get(input: ReceiptKey): RequestRecord | undefined {
      return queries.get(
        `SELECT ${columns.join(",")} FROM request_receipts WHERE ${predicate}`,
        ...keys(input),
      ) as RequestRecord | undefined;
    },
    inFlight(after: ReceiptKey | undefined, limit: number): RequestRecord[] {
      integer(limit, 1);
      return queries.all(
        `SELECT ${columns.join(",")} FROM request_receipts WHERE ${active}${
          after
            ? ` AND rowid>(SELECT rowid FROM request_receipts WHERE ${predicate})`
            : ""
        } ORDER BY rowid LIMIT ?`,
        ...(after ? keys(after) : []),
        limit,
      ) as unknown as RequestRecord[];
    },
    /** Restart rebuilds only reservations that might still have a native outcome. */
    taskCreateReservations(): string[] {
      return queries.all(
        `SELECT json_extract(receipt_json,'$.key') AS key FROM request_receipts WHERE method='tasks.createSession' AND receipt_kind='task-create-pending' AND dispatched_at IS NOT NULL AND ${active}`,
      ).flatMap(({ key }) => typeof key === "string" ? [key] : []);
    },
    /** Only exact, dispatched creation evidence can hold a native root pending. */
    pendingTaskCreate(
      instance: string,
      directory: string,
      kind: string,
      key: string,
    ): boolean {
      return !!queries.get(
        `SELECT 1 FROM request_receipts WHERE method='tasks.createSession' AND scope_instance=? AND receipt_kind='task-create-pending' AND dispatched_at IS NOT NULL AND ${active} AND json_extract(receipt_json,'$.directory')=? AND json_extract(receipt_json,'$.kind')=? AND json_extract(receipt_json,'$.key')=? LIMIT 1`,
        instance,
        directory,
        kind,
        key,
      );
    },
    activeCount(principal: string, durableOnly = false): number {
      const row = queries.get(
        `SELECT COUNT(*) AS count FROM request_receipts WHERE principal=? AND ${active}${
          durableOnly ? " AND execution IN ('local','native')" : ""
        }`,
        key(principal),
      ) as { count: number };
      return row.count;
    },
  };
}

/** Metadata-only duplicate fences. Feature encoders own safe receipt JSON shapes. */
export class Requests {
  readonly #reads: ReturnType<typeof requestReadProjections>;

  constructor(readonly db: OtkDb) {
    this.#reads = requestReadProjections(connectionReadQueries(db.connection));
  }
  /** Restart rebuilds only reservations that might still have a native outcome. */
  taskCreateReservations(): string[] {
    return this.#reads.taskCreateReservations();
  }
  /** Only exact, dispatched creation evidence can hold a native root pending. */
  pendingTaskCreate(
    instance: string,
    directory: string,
    kind: string,
    key: string,
  ): boolean {
    return this.#reads.pendingTaskCreate(instance, directory, kind, key);
  }
  /** Durable admission order, including equal millisecond clocks. Features name conflict resources. */
  superseded(record: RequestRecord): boolean {
    return this.#reads.superseded(record);
  }
  windowInfo(id: string): { id: string; expires_at: number } | undefined {
    return this.#reads.windowInfo(id);
  }
  activeCount(principal: string, durableOnly = false): number {
    return this.#reads.activeCount(principal, durableOnly);
  }
  get(input: ReceiptKey): RequestRecord | undefined {
    return this.#reads.get(input);
  }
  admit(
    input: RequestRecord,
    tx?: StoreWrite,
    issuedWindow?: { id: string; expires_at: number },
  ): { inserted: boolean; record: RequestRecord } {
    return this.db.write(() => {
      input = {
        ...input,
        error_facts: input.error_facts ?? null,
        origin: input.origin ?? null,
        scope_instance: input.scope_instance ?? null,
      };
      validate(input);
      const replyCustody = input.execution === "native" &&
        input.receipt_kind === "pending-reply-custody" &&
        input.receipt_json !== null &&
        input.scope_instance !== null && input.scope_session !== null &&
        (input.method === "permission.reply" ||
          input.method === "question.reply" ||
          input.method === "question.reject");
      if (
        input.state !== "queued" || input.seq !== 1 ||
        input.dispatched_at !== null ||
        !replyCustody &&
          (input.receipt_json !== null || input.receipt_kind !== null) ||
        input.error_code !== null
      ) throw new Error("Invalid request admission state");
      if (
        issuedWindow && !this.get(input) && !this.windowInfo(input.window_id)
      ) {
        if (key(issuedWindow.id) !== input.window_id) {
          throw new TypeError("Wrong admission window");
        }
        integer(issuedWindow.expires_at);
        if (
          issuedWindow.expires_at <= input.accepted_at ||
          issuedWindow.expires_at > input.retention_until
        ) throw new Error("Request window expired or beyond retention");
        this.db.connection.prepare("INSERT INTO request_windows VALUES(?,?,?)")
          .run(issuedWindow.id, input.accepted_at, issuedWindow.expires_at);
      }
      // Conditional insertion leaves no partial admission even when a caller
      // catches a rejection inside a larger explicitly joined write scope.
      const inserted = this.db.connection.prepare(
        `INSERT INTO request_receipts (${columns.join(",")}) SELECT ${
          columns.map(() => "?").join(",")
        } FROM request_windows WHERE id=? AND created_at<=? AND expires_at>? AND expires_at<=?
        ON CONFLICT(principal,client_id,intent_key) DO NOTHING`,
      ).run(
        ...columns.map((name) => input[name] ?? null),
        input.window_id,
        input.accepted_at,
        input.accepted_at,
        input.retention_until,
      ).changes === 1;
      // Duplicate retries compare intent facts, not caller-supplied admission clocks.
      const existing = this.get(input);
      if (!inserted && existing) {
        for (
          const name of [
            "window_id",
            "method",
            "fingerprint",
            "execution",
          ] as const
        ) {
          if (existing[name] !== input[name]) {
            throw new Error("Request intent conflict");
          }
        }
        return { inserted: false, record: existing };
      }
      if (!inserted) {
        throw new Error(
          "Request window expired, unknown or beyond receipt retention",
        );
      }
      return { inserted: true, record: existing! };
    }, tx);
  }
  transition(
    input: ReceiptKey,
    expectedSeq: number,
    patch: Partial<RequestRecord>,
    tx?: StoreWrite,
  ): RequestRecord {
    return this.db.write(() => {
      integer(expectedSeq, 1);
      for (const name of Object.keys(patch)) {
        if (
          !mutable.includes(name as typeof mutable[number]) || name === "seq"
        ) throw new TypeError("Immutable receipt field");
      }
      const previous = this.get(input);
      if (!previous || previous.seq !== expectedSeq) {
        throw new Error("Request sequence conflict");
      }
      if (
        !["queued", "running", "waiting", "reconciling"].includes(
          previous.state,
        )
      ) throw new Error("Request already settled");
      const next = { ...previous, ...patch, seq: expectedSeq + 1 };
      validate(next);
      if (
        next.updated_at < previous.updated_at ||
        (previous.scope_instance != null &&
          next.scope_instance !== previous.scope_instance) ||
        (previous.dispatched_at !== null &&
          next.dispatched_at !== previous.dispatched_at)
      ) throw new Error("Request transition regressed");
      const result = this.db.connection.prepare(
        `UPDATE request_receipts SET ${
          mutable.map((name) => `${name}=?`).join(",")
        } WHERE ${predicate} AND seq=?`,
      ).run(
        ...mutable.map((name) => next[name] ?? null),
        ...keys(input),
        expectedSeq,
      );
      if (result.changes !== 1) throw new Error("Request sequence conflict");
      return this.get(input)!;
    }, tx);
  }
  inFlight(after: ReceiptKey | undefined, limit: number): RequestRecord[] {
    return this.#reads.inFlight(after, limit);
  }
  sweep(now: number, limit: number, tx?: StoreWrite): number {
    integer(now);
    integer(limit, 1);
    return this.db.write(() => {
      const result = this.db.connection.prepare(
        `DELETE FROM request_receipts WHERE rowid IN (SELECT r.rowid FROM request_receipts r WHERE r.state IN ('succeeded','failed','released') AND r.retention_until<=? AND NOT (${witness} AND r.scope_resource IS NOT NULL AND EXISTS (SELECT 1 FROM request_receipts older WHERE older.principal=r.principal AND older.scope_session IS r.scope_session AND older.scope_resource=r.scope_resource AND older.execution='native' AND older.state IN ('queued','running','waiting','reconciling') AND older.rowid<r.rowid)) ORDER BY r.retention_until LIMIT ?)`,
      ).run(now, limit);
      this.db.connection.prepare(
        "DELETE FROM request_windows WHERE id IN (SELECT id FROM request_windows w WHERE expires_at<=? AND NOT EXISTS (SELECT 1 FROM request_receipts r WHERE r.window_id=w.id) ORDER BY expires_at LIMIT ?)",
      ).run(now, limit);
      return Number(result.changes);
    }, tx);
  }
  window(
    now: number,
    durationMs: number,
    tx?: StoreWrite,
  ): { id: string; expires_at: number } {
    integer(now);
    integer(durationMs, 1);
    integer(now + durationMs);
    return this.db.write(() => {
      const value = { id: crypto.randomUUID(), expires_at: now + durationMs };
      this.db.connection.prepare("INSERT INTO request_windows VALUES(?,?,?)")
        .run(value.id, now, value.expires_at);
      return value;
    }, tx);
  }
}
