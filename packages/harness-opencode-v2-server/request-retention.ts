// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Storage, StorageWrite } from "@otk/contract";
import type { mapMessage } from "./classify.ts";
import { putRecord, Records } from "./records.ts";
import type { RequestOrigin } from "./native-operation.ts";

type RetainedMessage = ReturnType<typeof mapMessage>;

/**
 * Plugin position of an ephemeral native observation (form/permission
 * settlement, retry or future lifecycle event). Native durable messages are ordered by their session
 * aggregate's `seq`; ephemeral events have none. `after` is the last durable
 * sequence of the session aggregate delivered before the observation, so the
 * observation sits strictly between native `after` and `after + 1`, ordered by
 * `rank` among observations that share `after`.
 *
 * - `stream`: proven by delivery order (watermark, or the first durable event
 *   of the aggregate after the observation, which has `after + 1`).
 * - `lookup`: no durable event followed before disconnect; `after` is the
 *   native latest message sequence read after the observation (upper bound).
 * - `clock`: no sequence evidence; placed only by its native creation clock.
 * - `pending`: awaiting evidence; placed by clock until resolved.
 */
export interface RequestPosition {
  after: number | null;
  rank: number;
  basis: "stream" | "lookup" | "clock" | "pending";
}
export interface RetainedRequest {
  id: string;
  sessionID: string;
  request?: Record<string, unknown>;
  /** Stored without `sourceOrder`; the position projects it. */
  outcome?: RetainedMessage;
  position?: RequestPosition;
}
export interface RequestEdge {
  created: number;
  id: string;
  order?: number;
}
export type RequestIndex = "timeline" | "sequence" | "unanchored";
/** Convert a projected request record ID to its durable retention key. */
export const requestKey = (messageID: string): string =>
  messageID.replace(/^request:/, "");
/** V2 owns the record schema, migrations and position indexes. */
export interface RequestRetention {
  initialize(): Promise<void>;
  /** Existing index positions replaced since initial insertion, per session. */
  revision(sessionID: string): Promise<number>;
  get(sessionID: string, id: string): Promise<RetainedRequest | undefined>;
  submission(
    sessionID: string,
    messageID: string,
    origin: RequestOrigin,
  ): Promise<void>;
  submittedOrigin(
    sessionID: string,
    messageID: string,
  ): Promise<RequestOrigin | undefined>;
  put(
    value: RetainedRequest & { position: RequestPosition },
  ): Promise<RequestPosition>;
  put(value: RetainedRequest): Promise<RequestPosition | undefined>;
  /** Pending request facts from any transport; a settled outcome is kept. */
  observe(
    value: Required<Pick<RetainedRequest, "id" | "sessionID" | "request">>,
  ): Promise<void>;
  /** Next rank after the observations already placed at `after`. */
  rank(sessionID: string, after: number): Promise<number>;
  page(
    sessionID: string,
    before: RequestEdge | undefined,
    limit: number,
    index?: RequestIndex,
  ): Promise<readonly RetainedMessage[]>;
  /** Native revert boundary sequence staged for a session, if known. */
  cutoff(sessionID: string, seq?: number | null): Promise<number | undefined>;
  /** Retires sequence-anchored observations at or after a committed boundary. */
  retire(sessionID: string, from: number): Promise<number>;
  remove(sessionID: string): Promise<void>;
  close(): Promise<void>;
}
/** Projects a position into the protocol's numeric order. Never an integer. */
export function positionOrder(position: RequestPosition): number | undefined {
  return position.after === null || position.basis === "pending"
    ? undefined
    : position.after + position.rank / (position.rank + 1);
}
export const MAX_SETTLED_REQUESTS = 5000;
export const LEGACY_MIGRATION_CHUNK_SIZE = 100;
export const LEGACY_MIGRATION_YIELD_MS = 10;
export const LEGACY_MIGRATION_RETRY_BASE_MS = 100;
export const LEGACY_MIGRATION_RETRY_MAX_MS = 30_000;
export const LEGACY_MIGRATION_MAX_RETRIES = 8;

export type MigrationPhase =
  | "settled"
  | "identity"
  | "timeline"
  | "sequence"
  | "unanchored";

export interface MigrationState {
  readonly phase: MigrationPhase;
  readonly cursor?: string;
  /** Verified count of `requests/settled/` keys <= cursor during phase `"settled"`. */
  readonly settledCount?: number;
}

export interface RequestRetentionOptions {
  /** Rows processed per bounded legacy migration chunk (default 100). */
  readonly migrationChunkSize?: number;
  /** Cooperative delay between background migration chunks in ms (default 10). */
  readonly migrationYieldMs?: number;
  /** Initial backoff delay after a transient migration chunk error in ms (default 100). */
  readonly migrationRetryBaseMs?: number;
  /** Maximum backoff delay after repeated migration chunk errors in ms (default 30000). */
  readonly migrationRetryMaxMs?: number;
  /** Maximum consecutive failed migration chunks before pausing until restart (default 8). */
  readonly migrationMaxRetries?: number;
  /** Optional diagnostic sink for non-fatal background migration errors. */
  readonly onMigrationError?: (error: unknown) => void;
}

/** Encode a thin index pointer referencing the single canonical identity payload. */
export function encodeIndexPointer(id: string, sourceOrder?: number): string {
  return JSON.stringify(
    sourceOrder === undefined ? { ref: id } : { ref: id, sourceOrder },
  );
}

/** Decode either a thin index pointer or a legacy full-JSON index entry. */
export function decodeIndexEntry(
  raw: string,
  resolve: (id: string) => RetainedRequest | undefined,
): RetainedMessage | undefined {
  const parsed = parseJson(raw) as
    | { ref?: unknown; sourceOrder?: unknown }
    | RetainedMessage;
  if (
    parsed && typeof parsed === "object" && "ref" in parsed &&
    typeof parsed.ref === "string"
  ) {
    const record = resolve(parsed.ref);
    if (!record?.outcome) return undefined;
    return typeof parsed.sourceOrder === "number"
      ? { ...record.outcome, sourceOrder: parsed.sourceOrder }
      : record.outcome;
  }
  return parsed as RetainedMessage;
}

/** A settled request is a keyed transcript row, not a native message GET. */
export async function retainedRequestMessage(
  requests: Pick<RequestRetention, "get" | "cutoff">,
  sessionID: string,
  messageID: string,
): Promise<RetainedMessage | undefined> {
  const row = await requests.get(sessionID, requestKey(messageID));
  if (!row?.outcome || row.outcome.id !== messageID) return;
  const cutoff = await requests.cutoff(sessionID);
  if (
    cutoff !== undefined && row.position?.after != null &&
    row.position.after >= cutoff
  ) return;
  const { sourceOrder: _, ...outcome } = row.outcome;
  const sourceOrder = row.position && positionOrder(row.position);
  return { ...outcome, ...(sourceOrder !== undefined && { sourceOrder }) };
}
const prefix = (sessionID: string, kind: string) =>
  `requests/${kind}/${encodeURIComponent(sessionID)}/`;
const schemaKey = "requests/schema";
const migrationStateKey = "requests/migration";
const identityPrefix = "requests/identity/";
const settledPrefix = "requests/settled/";
const settledCountKey = "requests/settled-count";
const keyEncoder = new TextEncoder();
const migrationPhases: readonly MigrationPhase[] = [
  "settled",
  "identity",
  "timeline",
  "sequence",
  "unanchored",
];

/** UTF-8 byte comparison matching SQLite BINARY collation (PluginStore.scan). */
export function compareStorageKeys(left: string, right: string): number {
  const a = keyEncoder.encode(left), b = keyEncoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** Parse a `requests/settled/<created>/<encSessionID>/<encId>` index key. */
export function parseSettledKey(
  key: string,
): { created: number; sessionID: string; id: string } | undefined {
  if (!key.startsWith(settledPrefix)) return undefined;
  const parts = key.slice(settledPrefix.length).split("/");
  if (parts.length < 3 || !/^\d+$/.test(parts[0])) return undefined;
  const created = Number(parts[0]);
  if (!Number.isSafeInteger(created)) return undefined;
  try {
    const sessionID = decodeURIComponent(parts[1]);
    const id = decodeURIComponent(parts.slice(2).join("/"));
    if (!sessionID || !id) return undefined;
    return { created, sessionID, id };
  } catch {
    return undefined;
  }
}

/** Parse a `requests/<kind>/<encSessionID>/<suffix>` index key. */
export function parseIndexKey(
  key: string,
  kind: RequestIndex,
): { sessionID: string; suffix: string } | undefined {
  const base = `requests/${kind}/`;
  if (!key.startsWith(base)) return undefined;
  const tail = key.slice(base.length);
  const slash = tail.indexOf("/");
  if (slash <= 0 || slash === tail.length - 1) return undefined;
  try {
    const sessionID = decodeURIComponent(tail.slice(0, slash));
    if (!sessionID) return undefined;
    return { sessionID, suffix: tail.slice(slash + 1) };
  } catch {
    return undefined;
  }
}

/** Candidate identity record IDs referenced by a thin pointer or legacy full-JSON index row. */
export function candidateIndexRecordIds(raw: string): string[] {
  try {
    const parsed = parseJson(raw) as { ref?: unknown; id?: unknown };
    if (!parsed || typeof parsed !== "object") return [];
    if (typeof parsed.ref === "string" && parsed.ref) return [parsed.ref];
    if (typeof parsed.id === "string" && parsed.id) {
      const stripped = requestKey(parsed.id);
      return stripped === parsed.id ? [parsed.id] : [stripped, parsed.id];
    }
    return [];
  } catch {
    return [];
  }
}

/** Parse persisted background migration state, ignoring corrupt or unknown payloads. */
export function parseMigrationState(
  raw: string | undefined,
): MigrationState | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = parseJson(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const phase = parsed.phase;
    if (
      typeof phase !== "string" ||
      !migrationPhases.includes(phase as MigrationPhase)
    ) return undefined;
    if (parsed.cursor !== undefined && typeof parsed.cursor !== "string") {
      return undefined;
    }
    if (
      parsed.settledCount !== undefined &&
      (typeof parsed.settledCount !== "number" ||
        !Number.isSafeInteger(parsed.settledCount) ||
        parsed.settledCount < 0)
    ) return undefined;
    return {
      phase: phase as MigrationPhase,
      ...(parsed.cursor !== undefined && { cursor: parsed.cursor }),
      ...(parsed.settledCount !== undefined &&
        { settledCount: parsed.settledCount }),
    };
  } catch {
    return undefined;
  }
}

/** Return the next legacy migration phase after `phase`, or `undefined` when final. */
export function nextMigrationPhase(
  phase: MigrationPhase,
): MigrationPhase | undefined {
  const idx = migrationPhases.indexOf(phase);
  return idx >= 0 && idx + 1 < migrationPhases.length
    ? migrationPhases[idx + 1]
    : undefined;
}

/** Adjust Phase `"settled"` cursor count when a live mutation touches a key `<= cursor`. */
export function adjustMigrationSettledCount(
  state: MigrationState | undefined,
  key: string,
  delta: 1 | -1,
): MigrationState | undefined {
  if (state?.phase !== "settled" || state.cursor === undefined) {
    return undefined;
  }
  if (compareStorageKeys(key, state.cursor) > 0) return undefined;
  return {
    ...state,
    settledCount: Math.max(0, (state.settledCount ?? 0) + delta),
  };
}

/** Allow inline pruning in `put()` only once `requests/settled-count` has been reconciled. */
export function canPruneSettledInline(
  schema: string | undefined,
  migration: MigrationState | undefined,
): boolean {
  if (schema === "2" || schema === undefined) return true;
  return migration !== undefined && migration.phase !== "settled";
}

/** Validate an identity row's schema version, session ownership, and canonical storage key. */
export function isValidIdentityRow(
  row: unknown,
  rowKey: string,
  expectedSessionID?: string,
): row is RetainedRequest & { version: 1 } {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const candidate = row as Partial<RetainedRequest> & { version?: unknown };
  if (
    candidate.version !== 1 ||
    typeof candidate.sessionID !== "string" ||
    !candidate.sessionID ||
    typeof candidate.id !== "string" ||
    !candidate.id
  ) return false;
  if (
    expectedSessionID !== undefined &&
    candidate.sessionID !== expectedSessionID
  ) return false;
  return rowKey ===
    prefix(candidate.sessionID, "identity") +
      encodeURIComponent(candidate.id);
}

/** Bounded exponential backoff delay for transient background migration errors. */
export function migrationRetryDelayMs(
  attempt: number,
  baseMs = LEGACY_MIGRATION_RETRY_BASE_MS,
  maxMs = LEGACY_MIGRATION_RETRY_MAX_MS,
): number {
  if (baseMs <= 0 || maxMs <= 0) return 0;
  const safeAttempt = Math.max(0, Math.trunc(attempt));
  return Math.min(maxMs, baseMs * 2 ** safeAttempt);
}
const ascending = (value: number) =>
  String(Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value))))
    .padStart(16, "0");
const settledKey = (sessionID: string, id: string, created: number) =>
  `${settledPrefix}${ascending(created)}/${encodeURIComponent(sessionID)}/${
    encodeURIComponent(id)
  }`;
const reverseID = (id: string) =>
  Array.from(
    id.split(""),
    (char) => (65535 - char.charCodeAt(0)).toString(16).padStart(4, "0"),
  ).join("") + "ffff";
const descending = (value: number) =>
  String(Number.MAX_SAFE_INTEGER - value).padStart(16, "0");
const clockKey = (edge: { created: number; id: string }) =>
  descending(edge.created) + "/" + reverseID(edge.id);
const sequenceKey = (after: number, rank: number) =>
  descending(after) + "/" + descending(rank);
/** Exclusive scan start for `sourceOrder < order` in the sequence index. */
function sequenceAfter(order: number): string | null | undefined {
  const after = Math.floor(order), fraction = order - after;
  if (!fraction) return after < 1 ? null : descending(after - 1) + "/";
  return sequenceKey(after, Math.round(fraction / (1 - fraction)));
}
export class V2RequestRetention implements RequestRetention {
  readonly #records: Records;
  /** Submission provenance has no timeline indexes or background maintenance. */
  readonly #submissions: Records;
  readonly #migrationChunkSize: number;
  readonly #migrationYieldMs: number;
  readonly #migrationRetryBaseMs: number;
  readonly #migrationRetryMaxMs: number;
  readonly #migrationMaxRetries: number;
  readonly #onMigrationError?: (error: unknown) => void;
  #schema?: "1" | "2";
  #closed = false;
  #migrationLoop?: Promise<void>;
  #migrationTimer?: ReturnType<typeof setTimeout>;
  #wakeMigration?: () => void;

  constructor(
    storage?: () => Storage | undefined,
    readonly maxSettled = MAX_SETTLED_REQUESTS,
    options?: RequestRetentionOptions,
  ) {
    if (!Number.isSafeInteger(maxSettled) || maxSettled < 1) {
      throw new TypeError("Invalid settled request retention cap");
    }
    const chunkSize = options?.migrationChunkSize ??
      LEGACY_MIGRATION_CHUNK_SIZE;
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
      throw new TypeError("Invalid legacy migration chunk size");
    }
    const yieldMs = options?.migrationYieldMs ?? LEGACY_MIGRATION_YIELD_MS;
    if (!Number.isSafeInteger(yieldMs) || yieldMs < 0) {
      throw new TypeError("Invalid legacy migration yield delay");
    }
    const retryBaseMs = options?.migrationRetryBaseMs ??
      LEGACY_MIGRATION_RETRY_BASE_MS;
    if (!Number.isSafeInteger(retryBaseMs) || retryBaseMs < 0) {
      throw new TypeError("Invalid legacy migration retry base delay");
    }
    const retryMaxMs = options?.migrationRetryMaxMs ??
      LEGACY_MIGRATION_RETRY_MAX_MS;
    if (!Number.isSafeInteger(retryMaxMs) || retryMaxMs < retryBaseMs) {
      throw new TypeError("Invalid legacy migration retry max delay");
    }
    const maxRetries = options?.migrationMaxRetries ??
      LEGACY_MIGRATION_MAX_RETRIES;
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
      throw new TypeError("Invalid legacy migration max retries");
    }
    this.#migrationChunkSize = chunkSize;
    this.#migrationYieldMs = yieldMs;
    this.#migrationRetryBaseMs = retryBaseMs;
    this.#migrationRetryMaxMs = retryMaxMs;
    this.#migrationMaxRetries = maxRetries;
    this.#onMigrationError = options?.onMigrationError;
    this.#records = new Records(storage);
    this.#submissions = new Records(storage);
  }
  initialize(): Promise<void> {
    this.#closed = false;
    return Promise.all([
      this.#records.ordered(async () => {
        if (!this.#records.storage()) return;
        const previous = await this.#records.get(schemaKey);
        if (previous !== undefined && previous !== "1" && previous !== "2") {
          throw new Error("Unsupported V2 request schema");
        }
        if (previous === undefined) {
          await this.#records.persistStaged([putRecord(schemaKey, "2")]);
          this.#schema = "2";
          return;
        }
        await this.#records.persistStaged([]);
        this.#schema = previous;
        if (previous === "1") {
          this.#startMigration();
        }
      }),
      this.#submissions.ordered(() =>
        this.#submissions.storage()
          ? this.#submissions.persistStaged([])
          : Promise.resolve()
      ),
    ]).then(() => {});
  }
  /** Resolves once any active background legacy migration finishes or stops. */
  migrationDone(): Promise<void> {
    return this.#migrationLoop ?? Promise.resolve();
  }
  /** Run a single bounded migration chunk. Returns `true` if more work remains. */
  migrateStep(): Promise<boolean> {
    return this.#records.ordered(async () => {
      if (this.#closed || !this.#records.storage()) return false;
      const schema = await this.#records.get(schemaKey);
      if (schema === "2") {
        this.#schema = "2";
        return false;
      }
      if (schema !== "1") return false;
      this.#schema = "1";
      const state = parseMigrationState(
        await this.#records.get(migrationStateKey),
      ) ?? { phase: "settled" as const };
      if (state.phase === "settled") {
        return await this.#migrateSettledChunk(state);
      }
      if (state.phase === "identity") {
        return await this.#migrateIdentityChunk(state);
      }
      return await this.#migrateIndexChunk(state);
    });
  }
  #startMigration(): void {
    if (this.#migrationLoop || this.#closed || this.#schema !== "1") return;
    const loop = this.#runMigrationLoop().finally(() => {
      if (this.#migrationLoop === loop) this.#migrationLoop = undefined;
    });
    this.#migrationLoop = loop;
  }
  async #runMigrationLoop(): Promise<void> {
    let consecutiveErrors = 0;
    let nextDelayMs = this.#migrationYieldMs;
    while (!this.#closed && this.#schema === "1") {
      await this.#sleepMigrationDelay(nextDelayMs);
      if (this.#closed || this.#schema !== "1") break;
      try {
        const more = await this.migrateStep();
        consecutiveErrors = 0;
        nextDelayMs = this.#migrationYieldMs;
        if (!more) break;
      } catch (error) {
        if (this.#closed) break;
        this.#onMigrationError?.(error);
        consecutiveErrors++;
        if (consecutiveErrors > this.#migrationMaxRetries) break;
        nextDelayMs = migrationRetryDelayMs(
          consecutiveErrors - 1,
          this.#migrationRetryBaseMs,
          this.#migrationRetryMaxMs,
        );
      }
    }
  }
  #sleepMigrationDelay(delayMs: number): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        this.#migrationTimer = undefined;
        this.#wakeMigration = undefined;
        resolve();
      };
      this.#wakeMigration = done;
      this.#migrationTimer = setTimeout(done, delayMs);
    });
  }
  #cancelMigrationTimer(): void {
    if (this.#migrationTimer !== undefined) {
      clearTimeout(this.#migrationTimer);
      this.#migrationTimer = undefined;
    }
    const wake = this.#wakeMigration;
    this.#wakeMigration = undefined;
    wake?.();
  }
  async #migrateSettledChunk(state: MigrationState): Promise<boolean> {
    const rows = await this.#records.scan(
      settledPrefix,
      this.#migrationChunkSize,
      state.cursor,
    );
    if (!rows.length) {
      await this.#records.batch([
        putRecord(settledCountKey, String(state.settledCount ?? 0)),
        putRecord(migrationStateKey, JSON.stringify({ phase: "identity" })),
      ]);
      return true;
    }
    const writes: StorageWrite[] = [];
    let valid = 0;
    for (const entry of rows) {
      const parsed = parseSettledKey(entry.key);
      if (parsed) {
        const record = await this.#readSafe(parsed.sessionID, parsed.id);
        if (record && this.#settledKeyOf(record) === entry.key) {
          valid++;
          continue;
        }
      }
      writes.push({ kind: "delete", key: entry.key });
    }
    const nextState: MigrationState = {
      phase: "settled",
      cursor: rows.at(-1)!.key,
      settledCount: (state.settledCount ?? 0) + valid,
    };
    writes.push(putRecord(migrationStateKey, JSON.stringify(nextState)));
    await this.#records.batch(writes);
    return true;
  }
  async #migrateIdentityChunk(state: MigrationState): Promise<boolean> {
    const settledCount = Number(
      await this.#records.get(settledCountKey) ?? 0,
    );
    if (settledCount > this.maxSettled) {
      await this.#pruneSettled(this.#migrationChunkSize);
      return true;
    }
    const rows = await this.#records.scan(
      identityPrefix,
      this.#migrationChunkSize,
      state.cursor,
    );
    if (!rows.length) {
      await this.#records.batch([
        putRecord(migrationStateKey, JSON.stringify({ phase: "timeline" })),
      ]);
      return true;
    }
    let oldestSettledKey: string | undefined;
    if (settledCount >= this.maxSettled) {
      const [oldest] = await this.#records.scan(settledPrefix, 1);
      oldestSettledKey = oldest?.key;
    }
    const writes: StorageWrite[] = [];
    const enrolledInBatch = new Set<string>();
    let addedSettled = 0;
    for (const { key: rowKey, value } of rows) {
      let parsed: unknown;
      try {
        parsed = parseJson(value);
      } catch {
        continue;
      }
      if (!isValidIdentityRow(parsed, rowKey)) continue;
      const sKey = this.#settledKeyOf(parsed);
      if (!sKey) continue; // Pending request or legacy submission:* record -- preserve untouched.
      // Check fast-path eviction BEFORE get(sKey): oldestSettledKey is the minimum key
      // in requests/settled/, so any sKey < oldestSettledKey cannot exist there or in enrolledInBatch.
      if (
        settledCount >= this.maxSettled &&
        oldestSettledKey !== undefined &&
        compareStorageKeys(sKey, oldestSettledKey) < 0
      ) {
        this.#replace(writes, parsed, undefined, false);
        continue;
      }
      if (
        enrolledInBatch.has(sKey) ||
        (await this.#records.get(sKey)) !== undefined
      ) {
        continue;
      }
      writes.push(putRecord(sKey, ""));
      enrolledInBatch.add(sKey);
      addedSettled++;
    }
    if (addedSettled > 0) {
      writes.push(
        putRecord(settledCountKey, String(settledCount + addedSettled)),
      );
    }
    writes.push(
      putRecord(
        migrationStateKey,
        JSON.stringify({ phase: "identity", cursor: rows.at(-1)!.key }),
      ),
    );
    await this.#records.batch(writes);
    return true;
  }
  async #migrateIndexChunk(state: MigrationState): Promise<boolean> {
    const kind = state.phase as RequestIndex;
    const indexPrefix = `requests/${kind}/`;
    const rows = await this.#records.scan(
      indexPrefix,
      this.#migrationChunkSize,
      state.cursor,
    );
    if (!rows.length) {
      const next = nextMigrationPhase(kind);
      if (next !== undefined) {
        await this.#records.batch([
          putRecord(migrationStateKey, JSON.stringify({ phase: next })),
        ]);
        return true;
      }
      await this.#records.batch([
        putRecord(schemaKey, "2"),
        { kind: "delete", key: migrationStateKey },
      ]);
      this.#schema = "2";
      return false;
    }
    const writes: StorageWrite[] = [];
    for (const { key, value } of rows) {
      const parsedKey = parseIndexKey(key, kind);
      let expectedValue: string | undefined;
      if (parsedKey) {
        for (const candidate of candidateIndexRecordIds(value)) {
          const record = await this.#readSafe(parsedKey.sessionID, candidate);
          if (!record) continue;
          const match = this.#keys(record).find(([k]) => k === key);
          if (match) {
            expectedValue = match[1];
            break;
          }
        }
      }
      if (expectedValue === undefined) {
        writes.push({ kind: "delete", key });
      } else if (value !== expectedValue) {
        writes.push(putRecord(key, expectedValue));
      }
    }
    writes.push(
      putRecord(
        migrationStateKey,
        JSON.stringify({ phase: kind, cursor: rows.at(-1)!.key }),
      ),
    );
    await this.#records.batch(writes);
    return true;
  }
  /** Await the small durable provenance commit, never the retained-history tail. */
  submission(
    sessionID: string,
    messageID: string,
    origin: RequestOrigin,
  ): Promise<void> {
    return this.#submissions.ordered(() =>
      this.#submissions.batch([
        putRecord(
          prefix(sessionID, "submission") + encodeURIComponent(messageID),
          origin,
        ),
      ])
    );
  }
  async submittedOrigin(
    sessionID: string,
    messageID: string,
  ): Promise<RequestOrigin | undefined> {
    const origin = await this.#submissions.ordered(() =>
      this.#submissions.get(
        prefix(sessionID, "submission") + encodeURIComponent(messageID),
      )
    );
    if (origin === "composer" || origin === "palette" || origin === "api") {
      return origin;
    }
    if (origin !== undefined) throw new Error("Invalid V2 submission origin");
    // Existing installs retain the old exact-message provenance until removal.
    const legacy = (await this.get(sessionID, `submission:${messageID}`))
      ?.request?.origin;
    return legacy === "composer" || legacy === "palette" || legacy === "api"
      ? legacy
      : undefined;
  }
  get(sessionID: string, id: string): Promise<RetainedRequest | undefined> {
    return this.#records.ordered(() => this.#read(sessionID, id));
  }
  async #read(
    sessionID: string,
    id: string,
  ): Promise<RetainedRequest | undefined> {
    const value = await this.#records.get(
      prefix(sessionID, "identity") + encodeURIComponent(id),
    );
    if (!value) return;
    const row = parseJson<RetainedRequest & { version: unknown }>(value);
    if (row.version !== 1 || row.sessionID !== sessionID || row.id !== id) {
      throw new Error("Invalid V2 retained request");
    }
    return row;
  }
  async #readSafe(
    sessionID: string,
    id: string,
  ): Promise<RetainedRequest | undefined> {
    const key = prefix(sessionID, "identity") + encodeURIComponent(id);
    const raw = await this.#records.get(key);
    if (raw === undefined) return undefined;
    try {
      const parsed = parseJson(raw);
      return isValidIdentityRow(parsed, key, sessionID) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  #keys(value: RetainedRequest): [string, string][] {
    const { outcome, position } = value;
    if (
      !outcome ||
      typeof outcome.id !== "string" ||
      !outcome.id ||
      typeof outcome.time?.created !== "number" ||
      !Number.isFinite(outcome.time.created)
    ) return [];
    const edge = { created: outcome.time.created, id: outcome.id };
    const keys: [string, string][] = [[
      prefix(value.sessionID, "timeline") + clockKey(edge),
      encodeIndexPointer(value.id),
    ]];
    const order = position &&
        typeof position.after === "number" &&
        Number.isFinite(position.after) &&
        typeof position.rank === "number" &&
        Number.isFinite(position.rank)
      ? positionOrder(position)
      : undefined;
    if (order !== undefined) {
      keys.push([
        prefix(value.sessionID, "sequence") +
        sequenceKey(position!.after!, position!.rank),
        encodeIndexPointer(value.id, order),
      ]);
    } else if (position) {
      // Pending and clock positions keep a clock placement, so an
      // interrupted resolution never leaves the record without a page index.
      keys.push([
        prefix(value.sessionID, "unanchored") + clockKey(edge),
        encodeIndexPointer(value.id),
      ]);
    }
    return keys;
  }
  #settledKeyOf(value: RetainedRequest): string | undefined {
    return value.outcome &&
        typeof value.outcome.time?.created === "number" &&
        Number.isFinite(value.outcome.time.created)
      ? settledKey(value.sessionID, value.id, value.outcome.time.created)
      : undefined;
  }
  async #applyMigrationSettledMutations(
    writes: StorageWrite[],
    mutations: readonly { key: string; delta: 1 | -1 }[],
  ): Promise<void> {
    if (!mutations.length || this.#schema === "2") return;
    let state = parseMigrationState(
      await this.#records.get(migrationStateKey),
    );
    if (state?.phase !== "settled" || state.cursor === undefined) return;
    let changed = false;
    for (const mutation of mutations) {
      const updated = adjustMigrationSettledCount(
        state,
        mutation.key,
        mutation.delta,
      );
      if (updated) {
        state = updated;
        changed = true;
      }
    }
    if (changed) {
      writes.push(putRecord(migrationStateKey, JSON.stringify(state)));
    }
  }
  async #adjustSettledCount(
    writes: StorageWrite[],
    delta: number,
  ): Promise<number> {
    const current = Number(await this.#records.get(settledCountKey) ?? 0);
    const next = Math.max(0, current + delta);
    writes.push(putRecord(settledCountKey, String(next)));
    return next;
  }
  async #pruneSettled(limit?: number): Promise<void> {
    let count = Number(await this.#records.get(settledCountKey) ?? 0);
    if (count <= this.maxSettled) return;
    let remaining = limit === undefined
      ? count - this.maxSettled
      : Math.min(count - this.maxSettled, limit);
    while (remaining > 0) {
      const batch = await this.#records.scan(
        settledPrefix,
        Math.min(remaining, 100),
      );
      if (!batch.length) {
        await this.#records.batch([putRecord(settledCountKey, "0")]);
        break;
      }
      const writes: StorageWrite[] = [];
      const removedSettledKeys: string[] = [];
      let removed = 0;
      for (const entry of batch) {
        const parsed = parseSettledKey(entry.key);
        if (parsed) {
          const previous = await this.#readSafe(parsed.sessionID, parsed.id);
          if (previous && this.#settledKeyOf(previous) === entry.key) {
            this.#replace(writes, previous, undefined, true);
          } else {
            writes.push({ kind: "delete", key: entry.key });
          }
        } else {
          writes.push({ kind: "delete", key: entry.key });
        }
        removedSettledKeys.push(entry.key);
        removed++;
        remaining--;
      }
      count = Math.max(0, count - removed);
      writes.push(putRecord(settledCountKey, String(count)));
      await this.#applyMigrationSettledMutations(
        writes,
        removedSettledKeys.map((key) => ({ key, delta: -1 as const })),
      );
      await this.#records.batch(writes);
    }
  }
  #replace(
    writes: StorageWrite[],
    previous: RetainedRequest | undefined,
    value?: RetainedRequest,
    previousSettledExists = false,
  ): {
    moved: boolean;
    delta: number;
    settledMutations: { key: string; delta: 1 | -1 }[];
  } {
    const moved = !!(
      previous?.outcome &&
      JSON.stringify(this.#keys(previous).map(([key]) => key)) !==
        JSON.stringify(value ? this.#keys(value).map(([key]) => key) : [])
    );
    const previousSettled = previous ? this.#settledKeyOf(previous) : undefined;
    const nextSettled = value ? this.#settledKeyOf(value) : undefined;
    const hadSettled = previousSettled !== undefined && previousSettledExists;
    const settledMutations: { key: string; delta: 1 | -1 }[] = [];
    if (previous) {
      for (const [key] of this.#keys(previous)) {
        writes.push({ kind: "delete", key });
      }
      if (hadSettled && previousSettled !== nextSettled) {
        writes.push({ kind: "delete", key: previousSettled });
        settledMutations.push({ key: previousSettled, delta: -1 });
      }
    }
    if (value) {
      for (const [key, row] of this.#keys(value)) {
        writes.push(putRecord(key, row));
      }
      if (nextSettled && (!hadSettled || nextSettled !== previousSettled)) {
        writes.push(putRecord(nextSettled, ""));
        settledMutations.push({ key: nextSettled, delta: 1 });
      }
      const { outcome, ...rest } = value;
      if (outcome) {
        const { sourceOrder: _, ...stored } = outcome;
        writes.push(putRecord(
          prefix(value.sessionID, "identity") + encodeURIComponent(value.id),
          JSON.stringify({ ...rest, outcome: stored, version: 1 }),
        ));
      } else {
        writes.push(putRecord(
          prefix(value.sessionID, "identity") + encodeURIComponent(value.id),
          JSON.stringify({ ...rest, version: 1 }),
        ));
      }
    } else if (previous) {
      writes.push({
        kind: "delete",
        key: prefix(previous.sessionID, "identity") +
          encodeURIComponent(previous.id),
      });
    }
    const delta = (nextSettled ? 1 : 0) - (hadSettled ? 1 : 0);
    return { moved, delta, settledMutations };
  }
  put(
    value: RetainedRequest & { position: RequestPosition },
  ): Promise<RequestPosition>;
  put(value: RetainedRequest): Promise<RequestPosition | undefined>;
  put(value: RetainedRequest): Promise<RequestPosition | undefined> {
    return this.#records.ordered(async () => {
      const previous = await this.#read(value.sessionID, value.id);
      let position = value.position;
      // A new sequence placement takes its rank inside the same serialized
      // write as its index, not from a separate concurrent read.
      if (position && position.after !== null && position.rank === 0) {
        position = {
          ...position,
          rank: previous?.position?.after === position.after &&
              previous.position.rank > 0
            ? previous.position.rank
            : await this.#nextRank(value.sessionID, position.after),
        };
      }
      const prevSettled = previous ? this.#settledKeyOf(previous) : undefined;
      const prevSettledExists = prevSettled !== undefined &&
        (await this.#records.get(prevSettled)) !== undefined;
      const writes: StorageWrite[] = [];
      const { moved, delta, settledMutations } = this.#replace(
        writes,
        previous,
        { ...value, position },
        prevSettledExists,
      );
      if (moved) {
        await this.#advanceRevision(writes, value.sessionID, 1);
      }
      const nextCount = delta !== 0
        ? await this.#adjustSettledCount(writes, delta)
        : 0;
      await this.#applyMigrationSettledMutations(writes, settledMutations);
      await this.#records.batch(writes);
      if (delta > 0 && nextCount > this.maxSettled) {
        const effectiveSchema = this.#schema ??
          (this.#records.storage()
            ? await this.#records.get(schemaKey)
            : undefined);
        const migration = effectiveSchema === "1"
          ? parseMigrationState(await this.#records.get(migrationStateKey))
          : undefined;
        if (canPruneSettledInline(effectiveSchema, migration)) {
          await this.#pruneSettled(
            effectiveSchema === "1" ? this.#migrationChunkSize : undefined,
          );
        }
      }
      if (!this.#closed && this.#schema === "1" && !this.#migrationLoop) {
        this.#startMigration();
      }
      return position;
    });
  }
  observe(
    value: Required<Pick<RetainedRequest, "id" | "sessionID" | "request">>,
  ): Promise<void> {
    return this.#records.ordered(async () => {
      const previous = await this.#read(value.sessionID, value.id);
      if (
        previous?.outcome ||
        JSON.stringify(previous?.request) === JSON.stringify(value.request)
      ) return;
      const writes: StorageWrite[] = [];
      this.#replace(writes, previous, { ...previous, ...value });
      await this.#records.batch(writes);
    });
  }
  async #advanceRevision(
    writes: StorageWrite[],
    sessionID: string,
    delta: number,
  ) {
    writes.push(
      putRecord(
        prefix(sessionID, "placement").slice(0, -1),
        String(await this.#readRevision(sessionID) + delta),
      ),
    );
  }
  revision(sessionID: string): Promise<number> {
    return this.#records.ordered(() => this.#readRevision(sessionID));
  }
  async #readRevision(sessionID: string): Promise<number> {
    return Number(
      await this.#records.get(prefix(sessionID, "placement").slice(0, -1)) ?? 0,
    );
  }
  rank(sessionID: string, after: number): Promise<number> {
    return this.#records.ordered(() => this.#nextRank(sessionID, after));
  }
  async #nextRank(sessionID: string, after: number): Promise<number> {
    const key = prefix(sessionID, "sequence") + descending(after) + "/",
      [top] = await this.#records.scan(key, 1);
    return top
      ? Number.MAX_SAFE_INTEGER - Number(top.key.slice(key.length)) + 1
      : 1;
  }
  async page(
    sessionID: string,
    before: RequestEdge | undefined,
    limit: number,
    index: RequestIndex = "timeline",
  ): Promise<readonly RetainedMessage[]> {
    const key = prefix(sessionID, index);
    let after: string | undefined;
    if (index === "sequence") {
      const start = before?.order === undefined
        ? undefined
        : sequenceAfter(before.order);
      if (start === null) return [];
      after = start === undefined ? undefined : key + start;
    } else if (before) after = key + clockKey(before);
    return await this.#records.ordered(async () => {
      const rows = await this.#records.scan(key, limit, after);
      const messages: RetainedMessage[] = [];
      for (const { value } of rows) {
        const parsed = parseJson(value) as { ref?: unknown };
        const resolved = parsed && typeof parsed === "object" &&
            typeof parsed.ref === "string"
          ? await this.#read(sessionID, parsed.ref)
          : undefined;
        const message = decodeIndexEntry(value, () => resolved);
        if (message) messages.push(message);
      }
      return messages;
    });
  }
  cutoff(sessionID: string, seq?: number | null): Promise<number | undefined> {
    const key = prefix(sessionID, "cutoff").slice(0, -1);
    return this.#records.ordered(async () => {
      if (seq === undefined) {
        const value = await this.#records.get(key);
        return value === undefined ? undefined : Number(value);
      }
      await this.#records.batch([
        seq === null ? { kind: "delete", key } : putRecord(key, String(seq)),
      ]);
      return seq ?? undefined;
    });
  }
  retire(sessionID: string, from: number): Promise<number> {
    return this.#records.ordered(async () => {
      const key = prefix(sessionID, "sequence");
      let retired = 0;
      for (;;) {
        // Newest positions sort first; stop at the first one before the boundary.
        const rows = (await this.#records.scan(key, 100)).filter((row) =>
          Number.MAX_SAFE_INTEGER -
              Number(row.key.slice(key.length, key.length + 16)) >= from
        );
        if (!rows.length) break;
        const writes: StorageWrite[] = [];
        const settledMutations: { key: string; delta: 1 | -1 }[] = [];
        const retiredIds = new Set<string>();
        let moved = 0;
        let delta = 0;
        for (const row of rows) {
          const candidates = candidateIndexRecordIds(row.value);
          let previous: RetainedRequest | undefined;
          for (const candidate of candidates) {
            const found = await this.#readSafe(sessionID, candidate);
            if (found && this.#keys(found).some(([k]) => k === row.key)) {
              previous = found;
              break;
            }
          }
          if (previous) {
            if (!retiredIds.has(previous.id)) {
              retiredIds.add(previous.id);
              const prevSettled = this.#settledKeyOf(previous);
              const prevSettledExists = prevSettled !== undefined &&
                (await this.#records.get(prevSettled)) !== undefined;
              const changed = this.#replace(
                writes,
                previous,
                undefined,
                prevSettledExists,
              );
              if (changed.moved) moved++;
              delta += changed.delta;
              settledMutations.push(...changed.settledMutations);
              retired++;
            } else {
              writes.push({ kind: "delete", key: row.key });
            }
          } else {
            writes.push({ kind: "delete", key: row.key });
          }
        }
        if (moved) await this.#advanceRevision(writes, sessionID, moved);
        if (delta !== 0) await this.#adjustSettledCount(writes, delta);
        await this.#applyMigrationSettledMutations(writes, settledMutations);
        await this.#records.batch(writes);
      }
      return retired;
    });
  }
  remove(sessionID: string): Promise<void> {
    return Promise.all([
      this.#submissions.ordered(async () => {
        for (;;) {
          const rows = await this.#submissions.scan(
            prefix(sessionID, "submission"),
            100,
          );
          if (!rows.length) break;
          await this.#submissions.batch(
            rows.map(({ key }) => ({ kind: "delete" as const, key })),
          );
        }
      }),
      this.#records.ordered(async () => {
        for (
          const kind of [
            "identity",
            "timeline",
            "sequence",
            "unanchored",
            "cutoff",
            "placement",
          ]
        ) {
          for (;;) {
            const scope = prefix(sessionID, kind);
            if (kind === "cutoff" || kind === "placement") {
              const key = scope.slice(0, -1);
              if (await this.#records.get(key) !== undefined) {
                await this.#records.batch([{ kind: "delete", key }]);
              }
              break;
            }
            const rows = await this.#records.scan(scope, 100);
            if (!rows.length) break;
            const writes: StorageWrite[] = [];
            const removedSettledSet = new Set<string>();
            for (const row of rows) {
              if (kind === "identity") {
                try {
                  const record = parseJson(row.value);
                  if (isValidIdentityRow(record, row.key, sessionID)) {
                    const key = this.#settledKeyOf(record);
                    if (
                      key &&
                      !removedSettledSet.has(key) &&
                      await this.#records.get(key) !== undefined
                    ) {
                      writes.push({ kind: "delete", key });
                      removedSettledSet.add(key);
                    }
                  }
                } catch { /* ignore malformed legacy row during removal */ }
              }
              writes.push({ kind: "delete", key: row.key });
            }
            if (removedSettledSet.size) {
              await this.#adjustSettledCount(writes, -removedSettledSet.size);
              await this.#applyMigrationSettledMutations(
                writes,
                Array.from(
                  removedSettledSet,
                  (key) => ({ key, delta: -1 as const }),
                ),
              );
            }
            await this.#records.batch(writes);
          }
        }
      }),
    ]).then(() => {});
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#cancelMigrationTimer();
    const loop = this.#migrationLoop;
    if (loop) await loop;
    await Promise.all([this.#records.close(), this.#submissions.close()]);
  }
}
