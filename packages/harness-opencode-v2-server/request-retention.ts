// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Storage, StorageWrite } from "@otk/contract";
import type { mapMessage } from "./classify.ts";
import { putRecord, Records } from "./records.ts";
import {
  ageKey,
  agePrefix,
  LIFECYCLE_BATCH,
  type LifecycleBackfill,
  MAX_RETAINED_REQUESTS,
  parseAgeKey,
  parseBackfill,
  parseRecordTail,
  pointerDelta,
  recordAge,
  recountAfter,
} from "./request-lifecycle.ts";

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
  /** First observation of a record that has no outcome yet. */
  observed?: number;
  /** The native fact a record made without its ID turned out to describe. */
  native?: string;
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
  put(
    value: RetainedRequest & { position: RequestPosition },
  ): Promise<RequestPosition>;
  put(value: RetainedRequest): Promise<RequestPosition | undefined>;
  /** Pending request facts from any transport; a settled outcome is kept. */
  observe(
    value: Required<Pick<RetainedRequest, "id" | "sessionID" | "request">>,
  ): Promise<void>;
  /** The first native ID to claim a record keeps it; returns whether this one
   * has it. */
  claim(sessionID: string, id: string, native: string): Promise<boolean>;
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
  /** One bounded migration or pruning step; false when nothing is left to do. */
  maintain(): Promise<boolean>;
  close(): Promise<void>;
}
/** Projects a position into the protocol's numeric order. Never an integer. */
export function positionOrder(position: RequestPosition): number | undefined {
  return position.after === null || position.basis === "pending"
    ? undefined
    : position.after + position.rank / (position.rank + 1);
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

/** The record an index row belongs to; undefined when the row names none. */
export function indexOwner(raw: string): string | undefined {
  let row: { ref?: unknown; id?: unknown } | null;
  try {
    row = parseJson(raw);
  } catch {
    return;
  }
  if (typeof row?.ref === "string") return row.ref;
  return typeof row?.id === "string" ? requestKey(row.id) : undefined;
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
const identityPrefix = "requests/identity/";
const identityKey = (sessionID: string, id: string) =>
  prefix(sessionID, "identity") + encodeURIComponent(id);
const schemaKey = "requests/schema";
const countKey = "requests/settled-count";
const backfillKey = "requests/backfill";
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
function indexRows(value: RetainedRequest): [string, string][] {
  const { outcome, position } = value;
  if (!outcome) return [];
  const edge = { created: outcome.time.created, id: outcome.id };
  const rows: [string, string][] = [[
    prefix(value.sessionID, "timeline") + clockKey(edge),
    encodeIndexPointer(value.id),
  ]];
  const order = position && positionOrder(position);
  if (order !== undefined) {
    rows.push([
      prefix(value.sessionID, "sequence") +
      sequenceKey(position!.after!, position!.rank),
      encodeIndexPointer(value.id, order),
    ]);
  } else if (position) {
    // Pending and clock positions keep a clock placement, so an
    // interrupted resolution never leaves the record without a page index.
    rows.push([
      prefix(value.sessionID, "unanchored") + clockKey(edge),
      encodeIndexPointer(value.id),
    ]);
  }
  return rows;
}
const pointerOf = (value: RetainedRequest) =>
  ageKey({
    created: recordAge(value),
    sessionID: value.sessionID,
    id: value.id,
  });
/** The placement fields an unreadable record still carries, if any. */
export function salvageRequest(
  sessionID: string,
  id: string,
  raw: string | undefined,
): RetainedRequest {
  const bare = { sessionID, id };
  let row: Partial<RetainedRequest> | null;
  try {
    row = raw === undefined ? null : parseJson(raw);
  } catch {
    return bare;
  }
  const outcome = row?.outcome, position = row?.position;
  if (
    typeof outcome?.id !== "string" ||
    typeof outcome.time?.created !== "number"
  ) {
    return typeof row?.observed === "number"
      ? { ...bare, observed: row.observed }
      : bare;
  }
  return {
    ...bare,
    outcome,
    ...(position && typeof position.rank === "number" &&
        (position.after === null || typeof position.after === "number")
      ? { position }
      : {}),
  };
}
/** Where the index rows of an unreadable record can be. Damaged fields may
 * name the place of another record, so check each row's owner. */
export function unreadableIndexKeys(
  salvaged: RetainedRequest,
  created: number,
): string[] {
  const { sessionID, id } = salvaged;
  const keys = new Set(indexRows(salvaged).map(([key]) => key));
  for (const messageID of [id, `request:${id}`]) {
    for (const kind of ["timeline", "unanchored"]) {
      keys.add(prefix(sessionID, kind) + clockKey({ created, id: messageID }));
    }
  }
  return [...keys];
}
/** The record count is read, changed and written by exactly one instance. */
const owners = new WeakMap<Storage, V2RequestRetention>();
export class V2RequestRetention implements RequestRetention {
  readonly #records: Records;
  readonly #cap: number;
  readonly #waiting: (id: string) => boolean;
  readonly #now: () => number;
  readonly #diagnostic: (error: unknown) => void;
  readonly #overdue: () => void;
  #owned?: Storage;
  #backfill?: LifecycleBackfill;
  /** Pointers up to here all belong to waiting requests. */
  #pruneAfter?: string;
  constructor(
    storage?: () => Storage | undefined,
    options: {
      cap?: number;
      /** Whether an unsettled request may still get an answer. */
      waiting?(id: string): boolean;
      now?(): number;
      diagnostic?(error: unknown): void;
      /** A write left more records than the cap: `maintain` has work again. */
      overdue?(): void;
    } = {},
  ) {
    this.#cap = options.cap ?? MAX_RETAINED_REQUESTS;
    if (!Number.isSafeInteger(this.#cap) || this.#cap < 1) {
      throw new TypeError("Invalid request retention cap");
    }
    this.#waiting = options.waiting ?? (() => false);
    this.#now = options.now ?? Date.now;
    this.#diagnostic = options.diagnostic ?? (() => {});
    this.#overdue = options.overdue ?? (() => {});
    this.#records = new Records(storage);
  }
  initialize(): Promise<void> {
    return this.#records.ordered(async () => {
      if (!this.#records.storage()) return;
      const schema = await this.#records.get(schemaKey);
      if (schema !== undefined && schema !== "1" && schema !== "2") {
        throw new Error("Unsupported V2 request schema");
      }
      this.#claim();
      this.#pruneAfter = undefined;
      if (this.#records.staged) {
        // Staged pointers were never part of the stored count: recount.
        this.#backfill = { phase: "pointers" };
        await this.#records.persistStaged([
          putRecord(schemaKey, "1"),
          putRecord(countKey, String(await this.#storedCount())),
          putRecord(backfillKey, JSON.stringify(this.#backfill)),
        ]);
        return;
      }
      const current = schema === "2" || schema === undefined &&
          !(await this.#records.keys(identityPrefix, 1)).length;
      if (current) this.#backfill = undefined;
      else {
        this.#backfill = parseBackfill(await this.#records.get(backfillKey));
      }
      await this.#records.batch([putRecord(schemaKey, current ? "2" : "1")]);
    });
  }
  #claim(): void {
    const storage = this.#records.storage();
    if (!storage || storage === this.#owned) return;
    if (owners.has(storage)) {
      throw new Error("Retained requests already have an owner");
    }
    this.#release();
    owners.set(this.#owned = storage, this);
  }
  #release(): void {
    if (this.#owned) owners.delete(this.#owned);
    this.#owned = undefined;
  }
  async #storedCount(): Promise<number> {
    const count = Number(await this.#records.get(countKey) ?? 0);
    return Number.isSafeInteger(count) && count > 0 ? count : 0;
  }
  /** The only path that writes age pointers, so the count and the running
   * recount always change in the same batch as the pointers they describe. */
  async #commit(
    writes: StorageWrite[],
    backfill = recountAfter(this.#backfill, writes),
  ): Promise<{ count: number; delta: number }> {
    this.#claim();
    const delta = pointerDelta(writes);
    const count = Math.max(0, await this.#storedCount() + delta);
    if (delta) writes.push(putRecord(countKey, String(count)));
    if (backfill && backfill !== this.#backfill) {
      writes.push(putRecord(backfillKey, JSON.stringify(backfill)));
    }
    await this.#records.batch(writes);
    this.#backfill = backfill;
    return { count, delta };
  }
  get(sessionID: string, id: string): Promise<RetainedRequest | undefined> {
    return this.#records.ordered(() => this.#read(sessionID, id));
  }
  async #read(
    sessionID: string,
    id: string,
  ): Promise<RetainedRequest | undefined> {
    const value = await this.#records.get(identityKey(sessionID, id));
    if (!value) return;
    const row = parseJson<RetainedRequest & { version: unknown }>(value);
    if (row.version !== 1 || row.sessionID !== sessionID || row.id !== id) {
      throw new Error("Invalid V2 retained request");
    }
    return row;
  }
  /** A record, or what is left of one that can no longer be read. */
  async #inspect(sessionID: string, id: string): Promise<
    | { record: RetainedRequest | undefined }
    | { salvaged: RetainedRequest; error: unknown }
  > {
    try {
      const record = await this.#read(sessionID, id);
      if (
        record?.outcome && (typeof record.outcome.id !== "string" ||
          typeof record.outcome.time?.created !== "number")
      ) throw new Error("Invalid V2 retained outcome");
      return { record };
    } catch (error) {
      let raw: string | undefined;
      try {
        raw = await this.#records.get(identityKey(sessionID, id));
      } catch { /* the stored value itself is not a record */ }
      return { salvaged: salvageRequest(sessionID, id, raw), error };
    }
  }
  async #present(key: string): Promise<boolean> {
    return await this.#records.get(key) !== undefined;
  }
  /** One step towards the cap: oldest first, passing over waiting requests. */
  async #prune(): Promise<{ progressed: boolean; more: boolean }> {
    const excess = await this.#storedCount() - this.#cap;
    if (excess <= 0) {
      this.#pruneAfter = undefined;
      return { progressed: false, more: false };
    }
    const keys = await this.#records.keys(
      agePrefix,
      LIFECYCLE_BATCH,
      this.#pruneAfter,
    );
    if (!keys.length && this.#pruneAfter === undefined) {
      await this.#records.batch([putRecord(countKey, "0")]);
      return { progressed: true, more: false };
    }
    const writes: StorageWrite[] = [];
    const unreadable: unknown[] = [];
    let removed = 0;
    for (const key of keys) {
      if (removed === excess) break;
      const pointer = parseAgeKey(key);
      if (!pointer) {
        writes.push({ kind: "delete", key });
        removed++;
        continue;
      }
      const { sessionID, id, created } = pointer;
      const found = await this.#inspect(sessionID, id);
      const record = "record" in found ? found.record : undefined;
      if (
        (record || "error" in found) && !record?.outcome &&
        this.#waiting(id)
      ) continue;
      if (record && pointerOf(record) !== key) {
        // The record moved without this pointer: keep exactly its own one.
        writes.push({ kind: "delete", key });
        if (await this.#present(pointerOf(record))) removed++;
        else writes.push(putRecord(pointerOf(record), ""));
        continue;
      }
      if (record) await this.#replace(writes, record);
      else {
        const { salvaged, error } = "salvaged" in found ? found : {
          salvaged: { sessionID, id },
          error: new Error("Retained request is missing"),
        };
        unreadable.push(error);
        writes.push(
          { kind: "delete", key },
          { kind: "delete", key: identityKey(sessionID, id) },
        );
        for (const key of unreadableIndexKeys(salvaged, created)) {
          const row = await this.#records.get(key);
          if (row !== undefined && (indexOwner(row) ?? id) === id) {
            writes.push({ kind: "delete", key });
          }
        }
      }
      removed++;
    }
    if (unreadable.length) {
      this.#diagnostic(
        new Error(
          `Removed ${unreadable.length} unreadable retained request(s)`,
          { cause: unreadable[0] },
        ),
      );
    }
    if (writes.length) {
      this.#pruneAfter = undefined;
      const { count } = await this.#commit(writes);
      return { progressed: true, more: count > this.#cap };
    }
    const more = keys.length === LIFECYCLE_BATCH;
    this.#pruneAfter = more ? keys.at(-1) : undefined;
    return { progressed: false, more };
  }
  /** Schema 2: point at every older record, then count the pointers once. */
  async #advanceBackfill(backfill: LifecycleBackfill): Promise<void> {
    const pointers = backfill.phase === "pointers";
    const keys = await this.#records.keys(
      pointers ? identityPrefix : agePrefix,
      LIFECYCLE_BATCH,
      backfill.after,
    );
    const after = keys.at(-1) ?? backfill.after;
    const done = keys.length < LIFECYCLE_BATCH;
    if (backfill.phase === "count") {
      const counted = backfill.counted + keys.length;
      if (!done) {
        await this.#commit([], { phase: "count", after, counted });
        return;
      }
      await this.#records.batch([
        putRecord(schemaKey, "2"),
        putRecord(countKey, String(counted)),
        { kind: "delete", key: backfillKey },
      ]);
      this.#backfill = undefined;
      return;
    }
    const writes: StorageWrite[] = [];
    for (const key of keys) {
      const tail = parseRecordTail(key.slice(identityPrefix.length));
      if (!tail) continue;
      const found = await this.#inspect(tail.sessionID, tail.id);
      const record = "record" in found ? found.record : found.salvaged;
      const pointer = record && pointerOf(record);
      if (pointer && !await this.#present(pointer)) {
        writes.push(putRecord(pointer, ""));
      }
    }
    await this.#commit(
      writes,
      done ? { phase: "count", counted: 0 } : { phase: "pointers", after },
    );
  }
  maintain(): Promise<boolean> {
    return this.#records.ordered(async () => {
      if (!this.#records.storage()) return false;
      const { progressed, more } = await this.#prune();
      if (progressed) return true;
      if (!this.#backfill) return more;
      await this.#advanceBackfill(this.#backfill);
      return true;
    });
  }
  /** Replaces a record with all its rows; returns whether its index moved. */
  async #replace(
    writes: StorageWrite[],
    previous: RetainedRequest | undefined,
    value?: RetainedRequest,
  ): Promise<boolean> {
    const before = previous ? indexRows(previous) : [];
    const after = value ? indexRows(value) : [];
    const moved = !!(
      previous?.outcome &&
      JSON.stringify(before.map(([key]) => key)) !==
        JSON.stringify(after.map(([key]) => key))
    );
    for (const [key] of before) writes.push({ kind: "delete", key });
    for (const [key, row] of after) writes.push(putRecord(key, row));
    const from = previous && pointerOf(previous);
    const to = value && pointerOf(value);
    // A record from before the backfill reaches it can lack its pointer.
    if (from && from !== to && await this.#present(from)) {
      writes.push({ kind: "delete", key: from });
    }
    if (to && !await this.#present(to)) writes.push(putRecord(to, ""));
    if (value) {
      const { outcome, ...rest } = value;
      const { sourceOrder: _, ...stored } = outcome ?? {};
      writes.push(putRecord(
        identityKey(value.sessionID, value.id),
        JSON.stringify({
          ...rest,
          ...(outcome && { outcome: stored }),
          version: 1,
        }),
      ));
    } else if (previous) {
      writes.push({
        kind: "delete",
        key: identityKey(previous.sessionID, previous.id),
      });
    }
    return moved;
  }
  /** Writes one record; growth past the cap removes at most one batch. What that
   * batch could not reach, or a request that just settled, is left to
   * `maintain`. */
  async #store(
    previous: RetainedRequest | undefined,
    value: RetainedRequest,
  ): Promise<void> {
    if (!value.outcome && value.observed === undefined) {
      value = { ...value, observed: previous?.observed ?? this.#now() };
    }
    if (previous?.native !== undefined && value.native === undefined) {
      value = { ...value, native: previous.native };
    }
    const writes: StorageWrite[] = [];
    if (await this.#replace(writes, previous, value)) {
      await this.#advanceRevision(writes, value.sessionID, 1);
    }
    const { count, delta } = await this.#commit(writes);
    if (count <= this.#cap) return;
    if (delta > 0) await this.#prune();
    if (await this.#storedCount() > this.#cap) this.#overdue();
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
      await this.#store(previous, { ...value, position });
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
      await this.#store(previous, { ...previous, ...value });
    });
  }
  claim(sessionID: string, id: string, native: string): Promise<boolean> {
    return this.#records.ordered(async () => {
      const record = await this.#read(sessionID, id);
      if (!record) return false;
      if (record.native === undefined) {
        await this.#store(record, { ...record, native });
        return true;
      }
      return record.native === native;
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
      const messages: RetainedMessage[] = [];
      // A removed unreadable record can leave index rows behind. Callers take a
      // short page as the end, so only the end of the index may cause one.
      for (;;) {
        const rows = await this.#records.scan(key, limit, after);
        for (const { value } of rows) {
          const parsed = parseJson(value) as { ref?: unknown };
          const resolved = parsed && typeof parsed === "object" &&
              typeof parsed.ref === "string"
            ? await this.#read(sessionID, parsed.ref)
            : undefined;
          const message = decodeIndexEntry(value, () => resolved);
          if (message) messages.push(message);
          if (messages.length === limit) return messages;
        }
        if (rows.length < limit) return messages;
        after = rows.at(-1)!.key;
      }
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
        let moved = 0;
        for (const row of rows) {
          const id = indexOwner(row.value);
          const previous = id === undefined
            ? undefined
            : await this.#read(sessionID, id);
          if (previous) {
            if (await this.#replace(writes, previous)) moved++;
          } else writes.push({ kind: "delete", key: row.key });
          retired++;
        }
        if (moved) await this.#advanceRevision(writes, sessionID, moved);
        await this.#commit(writes);
      }
      return retired;
    });
  }
  remove(sessionID: string): Promise<void> {
    return this.#records.ordered(async () => {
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
          const keys = await this.#records.keys(scope, 100);
          if (!keys.length) break;
          const writes: StorageWrite[] = [];
          for (const key of keys) {
            if (kind === "identity") {
              const id = decodeURIComponent(key.slice(scope.length));
              const found = await this.#inspect(sessionID, id);
              const record = "record" in found ? found.record : found.salvaged;
              const pointer = record && pointerOf(record);
              if (pointer && await this.#present(pointer)) {
                writes.push({ kind: "delete", key: pointer });
              }
            }
            writes.push({ kind: "delete", key });
          }
          await this.#commit(writes);
        }
      }
    });
  }
  async close(): Promise<void> {
    await this.#records.close();
    this.#release();
  }
}
