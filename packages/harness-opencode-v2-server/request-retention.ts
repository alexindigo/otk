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
const settledPrefix = "requests/settled/";
const settledCountKey = "requests/settled-count";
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
  constructor(
    storage?: () => Storage | undefined,
    readonly maxSettled = MAX_SETTLED_REQUESTS,
  ) {
    if (!Number.isSafeInteger(maxSettled) || maxSettled < 1) {
      throw new TypeError("Invalid settled request retention cap");
    }
    this.#records = new Records(storage);
    this.#submissions = new Records(storage);
  }
  initialize(): Promise<void> {
    return Promise.all([
      this.#records.ordered(async () => {
        if (!this.#records.storage()) return;
        const key = "requests/schema";
        const previous = await this.#records.get(key);
        if (previous !== undefined && previous !== "1") {
          throw new Error("Unsupported V2 request schema");
        }
        await this.#records.persistStaged([putRecord(key, "1")]);
      }),
      this.#submissions.ordered(() =>
        this.#submissions.storage()
          ? this.#submissions.persistStaged([])
          : Promise.resolve()
      ),
    ]).then(() => {});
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
  #keys(value: RetainedRequest): [string, string][] {
    const { outcome, position } = value;
    if (!outcome) return [];
    const edge = { created: outcome.time.created, id: outcome.id };
    const keys: [string, string][] = [[
      prefix(value.sessionID, "timeline") + clockKey(edge),
      encodeIndexPointer(value.id),
    ]];
    const order = position && positionOrder(position);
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
    return value.outcome
      ? settledKey(value.sessionID, value.id, value.outcome.time.created)
      : undefined;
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
  async #pruneSettled(): Promise<void> {
    let count = Number(await this.#records.get(settledCountKey) ?? 0);
    if (count <= this.maxSettled) return;
    let remaining = count - this.maxSettled;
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
      let removed = 0;
      for (const entry of batch) {
        const tail = entry.key.slice(settledPrefix.length);
        const parts = tail.split("/");
        if (parts.length >= 3) {
          const sessionID = decodeURIComponent(parts[1]);
          const id = decodeURIComponent(parts.slice(2).join("/"));
          const previous = await this.#read(sessionID, id);
          if (previous) {
            this.#replace(writes, previous);
          } else {
            writes.push({ kind: "delete", key: entry.key });
          }
        } else {
          writes.push({ kind: "delete", key: entry.key });
        }
        removed++;
        remaining--;
      }
      count = Math.max(0, count - removed);
      writes.push(putRecord(settledCountKey, String(count)));
      await this.#records.batch(writes);
    }
  }
  #replace(
    writes: StorageWrite[],
    previous: RetainedRequest | undefined,
    value?: RetainedRequest,
  ): { moved: boolean; delta: number } {
    const moved = !!(
      previous?.outcome &&
      JSON.stringify(this.#keys(previous).map(([key]) => key)) !==
        JSON.stringify(value ? this.#keys(value).map(([key]) => key) : [])
    );
    const previousSettled = previous ? this.#settledKeyOf(previous) : undefined;
    const nextSettled = value ? this.#settledKeyOf(value) : undefined;
    if (previous) {
      for (const [key] of this.#keys(previous)) {
        writes.push({ kind: "delete", key });
      }
      if (previousSettled && previousSettled !== nextSettled) {
        writes.push({ kind: "delete", key: previousSettled });
      }
    }
    if (value) {
      for (const [key, row] of this.#keys(value)) {
        writes.push(putRecord(key, row));
      }
      if (nextSettled && nextSettled !== previousSettled) {
        writes.push(putRecord(nextSettled, ""));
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
    const delta = (nextSettled ? 1 : 0) - (previousSettled ? 1 : 0);
    return { moved, delta };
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
      const writes: StorageWrite[] = [];
      const { moved, delta } = this.#replace(writes, previous, {
        ...value,
        position,
      });
      if (moved) {
        await this.#advanceRevision(writes, value.sessionID, 1);
      }
      const nextCount = delta !== 0
        ? await this.#adjustSettledCount(writes, delta)
        : 0;
      await this.#records.batch(writes);
      if (delta > 0 && nextCount > this.maxSettled) {
        await this.#pruneSettled();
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
        let moved = 0;
        let delta = 0;
        for (const row of rows) {
          const parsed = parseJson(row.value) as {
            ref?: unknown;
            id?: unknown;
          };
          const id = typeof parsed.ref === "string"
            ? parsed.ref
            : requestKey(String(parsed.id));
          const previous = await this.#read(sessionID, id);
          if (previous) {
            const changed = this.#replace(writes, previous);
            if (changed.moved) moved++;
            delta += changed.delta;
          } else writes.push({ kind: "delete", key: row.key });
          retired++;
        }
        if (moved) await this.#advanceRevision(writes, sessionID, moved);
        if (delta !== 0) await this.#adjustSettledCount(writes, delta);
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
            let removedSettled = 0;
            for (const row of rows) {
              if (kind === "identity") {
                try {
                  const record = parseJson(row.value) as RetainedRequest;
                  const key = this.#settledKeyOf(record);
                  if (key && await this.#records.get(key) !== undefined) {
                    writes.push({ kind: "delete", key });
                    removedSettled++;
                  }
                } catch { /* ignore malformed legacy row during removal */ }
              }
              writes.push({ kind: "delete", key: row.key });
            }
            if (removedSettled) {
              await this.#adjustSettledCount(writes, -removedSettled);
            }
            await this.#records.batch(writes);
          }
        }
      }),
    ]).then(() => {});
  }
  async close(): Promise<void> {
    await Promise.all([this.#records.close(), this.#submissions.close()]);
  }
}
