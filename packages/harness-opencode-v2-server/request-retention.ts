// SPDX-License-Identifier: LGPL-3.0-only
import type { Storage, StorageWrite } from "@otk/contract";
import type { mapMessage } from "./classify.ts";
import { putRecord, Records } from "./records.ts";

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
  constructor(storage?: () => Storage | undefined) {
    this.#records = new Records(storage);
  }
  initialize(): Promise<void> {
    return this.#records.ordered(async () => {
      if (!this.#records.storage()) return;
      const key = "requests/schema";
      const previous = await this.#records.get(key);
      if (previous !== undefined && previous !== "1") {
        throw new Error("Unsupported V2 request schema");
      }
      await this.#records.persistStaged([putRecord(key, "1")]);
    });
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
    const row = JSON.parse(value);
    if (row.version !== 1 || row.sessionID !== sessionID || row.id !== id) {
      throw new Error("Invalid V2 retained request");
    }
    return row;
  }
  #keys(value: RetainedRequest): [string, string][] {
    const { outcome, position } = value;
    if (!outcome) return [];
    const { sourceOrder: _, ...stored } = outcome;
    const edge = { created: outcome.time.created, id: outcome.id };
    const keys: [string, string][] = [[
      prefix(value.sessionID, "timeline") + clockKey(edge),
      JSON.stringify(stored),
    ]];
    const order = position && positionOrder(position);
    if (order !== undefined) {
      keys.push([
        prefix(value.sessionID, "sequence") +
        sequenceKey(position!.after!, position!.rank),
        JSON.stringify({ ...stored, sourceOrder: order }),
      ]);
    } else if (position) {
      // Pending and clock positions keep a clock placement, so an
      // interrupted resolution never leaves the record without a page index.
      keys.push([
        prefix(value.sessionID, "unanchored") + clockKey(edge),
        JSON.stringify(stored),
      ]);
    }
    return keys;
  }
  #replace(
    writes: StorageWrite[],
    previous: RetainedRequest | undefined,
    value?: RetainedRequest,
  ): boolean {
    const moved = !!(
      previous?.outcome &&
      JSON.stringify(this.#keys(previous).map(([key]) => key)) !==
        JSON.stringify(value ? this.#keys(value).map(([key]) => key) : [])
    );
    if (previous) {
      for (const [key] of this.#keys(previous)) {
        writes.push({ kind: "delete", key });
      }
    }
    if (value) {
      for (const [key, row] of this.#keys(value)) {
        writes.push(putRecord(key, row));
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
    return moved;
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
      if (this.#replace(writes, previous, { ...value, position })) {
        await this.#advanceRevision(writes, value.sessionID, 1);
      }
      await this.#records.batch(writes);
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
    return await this.#records.ordered(async () =>
      (await this.#records.scan(key, limit, after)).map(({ value }) =>
        JSON.parse(value) as RetainedMessage
      )
    );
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
          const id = requestKey(String(JSON.parse(row.value).id));
          const previous = await this.#read(sessionID, id);
          if (previous) {
            if (this.#replace(writes, previous)) moved++;
          } else writes.push({ kind: "delete", key: row.key });
          retired++;
        }
        if (moved) await this.#advanceRevision(writes, sessionID, moved);
        await this.#records.batch(writes);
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
          const rows = await this.#records.scan(scope, 100);
          if (!rows.length) break;
          await this.#records.batch(
            rows.map(({ key }) => ({ kind: "delete", key })),
          );
        }
      }
    });
  }
  close(): Promise<void> {
    return this.#records.close();
  }
}
