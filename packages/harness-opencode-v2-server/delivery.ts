// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { DatabaseSync } from "node:sqlite";
import type {
  DeliveryScan,
  PendingDeliveryReceipt,
  WitnessOutcome,
} from "./delivery-index.ts";
import { millis, record, text } from "./map.ts";
import { opencodeV2SessionID as ids, optionalSessionID } from "./ids.ts";
import { qualifyingIdlePredicateSql } from "./native-db.ts";
import { interpretTool, toolScalarSQL } from "./tool-interpretation.ts";
import { turnAnchorSQL } from "./turn-anchor.ts";

export interface Receipt {
  childID: string;
  receipt: string;
  received: number;
  started?: number;
}

/** One exact native message, optionally restricted to its named tool call. */
export interface DeliveryWitness {
  id: string;
  call?: string;
}
/** Only materialized parent results qualify. Enqueue/job state is not input. */
export function deliveryReceipt(
  value: unknown,
  receipt: string,
  received: number,
): Receipt | undefined {
  const raw = record(value), meta = record(raw.metadata);
  if (raw.type === "synthetic") {
    const childID = text(meta.childID);
    if (
      meta.source === "subagent" &&
      ["completed", "error", "cancelled"].includes(String(meta.state)) &&
      childID && optionalSessionID(childID) && received > 0
    ) {
      return { childID, receipt, received };
    }
    return;
  }
  const state = record(raw.state), time = record(raw.time);
  const tool = interpretTool(String(raw.name), state.input, state.metadata);
  const hasResult = state.resultReceived === 1 ||
    Array.isArray(state.content) &&
      state.content.some((part) =>
        record(part).type === "text" && typeof record(part).text === "string"
      );
  const completed = millis(time.completed),
    started = millis(time.ran ?? time.created);
  if (
    raw.type === "tool" && tool.name === "task" && hasResult &&
    state.status === "completed" && tool.metadata.status === "completed" &&
    tool.child && optionalSessionID(tool.child) && completed > 0 &&
    started > 0 && completed >= started
  ) {
    return { childID: tool.child, receipt, received: completed, started };
  }
}

function deliveryToolSQL(data: string): string {
  return `json_set(${
    toolScalarSQL(data)
  },'$.state.resultReceived',CASE WHEN json_type(${data},'$.state.content')='array' AND EXISTS(SELECT 1 FROM json_each(${data},'$.state.content') result WHERE json_extract(result.value,'$.type')='text' AND json_type(result.value,'$.text')='text') THEN 1 ELSE 0 END)`;
}

const cachedDeliverySchemas = new WeakMap<
  object,
  { split: boolean; receiptBound: boolean }
>();

/** Cache PRAGMA table_info schema checks once per native SQLite connection. */
export function deliverySchema(
  db: Pick<DatabaseSync, "prepare">,
): { split: boolean; receiptBound: boolean } {
  const existing = cachedDeliverySchemas.get(db);
  if (existing) return existing;
  const split = db.prepare("PRAGMA table_info(session_part)").all().some((r) =>
    r.name === "session_id"
  );
  const eventColumns = new Set(
    db.prepare("PRAGMA table_info(event)").all().map((r) => r.name),
  );
  const receiptBound = ["created", "aggregate_id", "type", "data", "seq"].every(
    (name) => eventColumns.has(name),
  );
  const value = { split, receiptBound };
  cachedDeliverySchemas.set(db, value);
  return value;
}

/** Extract the native session_message.id prefix from a delivery receipt key. */
export function receiptMessageID(receipt: string): string {
  const sep = receipt.indexOf(":");
  return sep === -1 ? receipt : receipt.slice(0, sep);
}

export type ToolDeliveryCandidate =
  | { kind: "receipt"; receipt: Receipt }
  | { kind: "pending"; id: string; receipt: string }
  | { kind: "non_delivery" };

/** Classify a subagent/task tool part strictly on V2's tool lifecycle:
 * - Valid completed delivery receipt -> "receipt".
 * - Any terminal tool state ("completed" | "error" | "denied") that did not
 *   parse as a delivery receipt -> "non_delivery" (no permanent pending leaks).
 * - Non-terminal tool state ("streaming" | "pending" | "running" | missing)
 *   -> "pending" so in-place updates at an already-scanned seq stay tracked. */
export function classifyToolDeliveryCandidate(
  value: unknown,
  receipt: string,
  received: number,
): ToolDeliveryCandidate {
  const parsed = deliveryReceipt(value, receipt, received);
  if (parsed) return { kind: "receipt", receipt: parsed };
  const raw = record(value);
  if (raw.type !== "tool") return { kind: "non_delivery" };
  const state = record(raw.state);
  const tool = interpretTool(String(raw.name), state.input, state.metadata);
  if (tool.name !== "task") return { kind: "non_delivery" };
  if (
    state.status === "completed" ||
    state.status === "error" ||
    state.status === "denied"
  ) {
    return { kind: "non_delivery" };
  }
  const child = tool.child && optionalSessionID(tool.child)
    ? ids.encode(tool.child)
    : "";
  return { kind: "pending", id: child, receipt };
}

/** Classify a single-witness lookup explicitly without letting enqueued
 * revalidation metadata mask an unjoined subagent receipt, and without ever
 * misclassifying a missing/non-terminal witness.call tool part as
 * non_delivery. */
export function classifyWitnessOutcome(input: {
  keysFound: number;
  updatesFound: number;
  pendingFound: number;
  hasCall?: boolean;
  rowsFound?: number;
}): WitnessOutcome {
  if (input.keysFound === 0) return "missing";
  if (input.updatesFound > 0) return "joined";
  if (input.pendingFound > 0) return "pending";
  if (input.hasCall && (input.rowsFound ?? 0) === 0) return "pending";
  return "non_delivery";
}

/** Decide whether a pending receipt with no matching SQLite candidate row
 * should stay pending (open in-flight assistant message awaiting split
 * session_part commit) or be dropped (deleted or closed by subsequent idle /
 * turn anchor, or non-tool synthetic receipt). */
export function classifyMissingPendingReceipt(
  receipt: string,
  messageStatus: { closed: boolean } | undefined,
): "pending" | "drop" {
  if (!messageStatus || messageStatus.closed) return "drop";
  return receipt.includes(":") ? "pending" : "drop";
}

/** Compute the next scan cursor. When a full page of candidate rows hits
 * limit, resume inside the page at [last.seq, last.ordinal]. When reaching
 * the tail (complete === true) on an open assistant message (no subsequent
 * message/idle exists because keys.length < limit), hold cursor at
 * [upper - 1, MAX_SAFE_INTEGER] so the next tail scan re-checks that single
 * open assistant message in O(1) if a session_part lands without SSE. */
export function nextScanCursor(
  upper: number,
  complete: boolean,
  tailType: string | undefined,
  lastRow: { seq: unknown; ordinal: unknown } | undefined,
  limit: number,
  rowCount: number,
): string {
  if (rowCount === limit && lastRow) {
    return JSON.stringify([lastRow.seq, lastRow.ordinal]);
  }
  if (complete && tailType === "assistant") {
    return JSON.stringify([upper - 1, Number.MAX_SAFE_INTEGER]);
  }
  return JSON.stringify([upper, Number.MAX_SAFE_INTEGER]);
}

function deliveryCandidatesSql(split: boolean, hasEventBound: boolean): string {
  // Promotion creates the parent message after enqueue, potentially after a
  // successor child execution. The materialized message proves receipt; the
  // exact matching enqueue bounds which child idle could have produced it.
  const receiptBound = hasEventBound
    ? `(SELECT e.created FROM event e WHERE e.aggregate_id=m.session_id AND e.type IN ('session.inbox.enqueued.1','session.inbox.enqueued') AND e.seq<m.seq AND json_valid(e.data) AND json_extract(e.data,'$.inboxID')=m.id ORDER BY e.seq DESC LIMIT 1)`
    : "NULL";
  return `candidates AS (
    SELECT m.seq,-1 AS ordinal,m.id AS receipt,m.time_created AS received,${receiptBound} AS enqueued,json_object('type','synthetic','metadata',json_extract(m.data,'$.metadata')) AS scalar
    FROM bounded m WHERE m.type='synthetic' AND json_valid(m.data) AND json_extract(m.data,'$.metadata.source')='subagent'
    UNION ALL
    SELECT m.seq,CAST(p.key AS INTEGER)*2,m.id||':'||json_extract(p.value,'$.id'),m.time_created,NULL,${
    deliveryToolSQL("p.value")
  }
    FROM bounded m,json_each(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,'$.content') p
    WHERE json_extract(p.value,'$.type')='tool' AND json_extract(p.value,'$.name') IN ('subagent','task')
    ${
    split
      ? `UNION ALL SELECT m.seq,p.ordinal*2+1,m.id||':'||json_extract(p.data,'$.id'),m.time_created,NULL,${
        deliveryToolSQL("p.data")
      } FROM session_part p JOIN bounded m ON m.session_id=p.session_id AND m.id=p.message_id WHERE p.session_id=? AND p.type='tool' AND json_valid(p.data) AND json_extract(p.data,'$.name') IN ('subagent','task')`
      : ""
  }
  )`;
}

function joinDeliveryCandidates(
  db: Pick<DatabaseSync, "prepare">,
  parentID: string,
  parent: string,
  rows: readonly Record<string, unknown>[],
): {
  updates: DeliveryScan["updates"];
  revalidated: string[];
  pending: PendingDeliveryReceipt[];
  matchedRowReceipts: Set<string>;
} {
  const matchedRowReceipts = new Set<string>();
  const receiptsByKey = new Map<string, Receipt>();
  const pendingToolsByKey = new Map<string, PendingDeliveryReceipt>();
  const revalidatedSet = new Set<string>();

  for (const r of rows) {
    const receiptKey = String(r.receipt);
    matchedRowReceipts.add(receiptKey);
    const scalar = parseJson(String(r.scalar));
    const raw = record(scalar);
    const received = Number(r.enqueued ?? r.received);
    if (raw.type === "synthetic") {
      const parsed = deliveryReceipt(scalar, receiptKey, received);
      if (parsed) {
        receiptsByKey.set(receiptKey, parsed);
        pendingToolsByKey.delete(receiptKey);
        if (r.enqueued != null) revalidatedSet.add(parsed.receipt);
      }
    } else if (raw.type === "tool") {
      const candidate = classifyToolDeliveryCandidate(
        scalar,
        receiptKey,
        received,
      );
      if (candidate.kind === "receipt") {
        receiptsByKey.set(receiptKey, candidate.receipt);
        pendingToolsByKey.delete(receiptKey);
      } else if (candidate.kind === "pending") {
        if (!receiptsByKey.has(receiptKey)) {
          const prev = pendingToolsByKey.get(receiptKey);
          pendingToolsByKey.set(receiptKey, {
            id: candidate.id || prev?.id || "",
            receipt: receiptKey,
          });
        }
      } else {
        if (!receiptsByKey.has(receiptKey)) {
          pendingToolsByKey.delete(receiptKey);
        }
      }
    }
  }

  const receipts = [...receiptsByKey.values()];
  const updates: DeliveryScan["updates"] = [];
  if (receipts.length) {
    const qualifyingIdle = qualifyingIdlePredicateSql("m");
    const children = db.prepare(
      `WITH terminals AS (
        SELECT wanted.key AS receipt_index,s.id,s.parent_id,
          (SELECT max(m.time_created) FROM session_message m WHERE m.session_id=s.id AND ${qualifyingIdle} AND m.time_created<=json_extract(wanted.value,'$.received')) AS terminal
        FROM json_each(?) wanted JOIN session_v2 s ON json_extract(wanted.value,'$.childID')=s.id
      ) SELECT t.*,(SELECT CASE WHEN count(*)=1 THEN min(m.id) END FROM session_message m WHERE m.session_id=t.id AND ${qualifyingIdle} AND m.time_created=t.terminal) AS run_id FROM terminals t`,
    ).all(JSON.stringify(receipts));
    for (const [index, receipt] of receipts.entries()) {
      const child = children.find((c) => Number(c.receipt_index) === index);
      const terminal = Number(child?.terminal);
      // Receipt order covers the latest proven terminal at or before receipt,
      // never a newer run. Equal-clock native terminals remain ambiguous.
      if (
        child && child.parent_id === parent && terminal > 0 &&
        terminal <= receipt.received &&
        (receipt.started === undefined || terminal >= receipt.started) &&
        typeof child.run_id === "string" && child.run_id
      ) {
        updates.push({
          id: ids.encode(receipt.childID),
          delivered: {
            parentID,
            receipt: receipt.receipt,
            terminal,
            runID: child.run_id,
          },
        });
      } else if (!child || child.parent_id === parent) {
        pendingToolsByKey.set(receipt.receipt, {
          id: ids.encode(receipt.childID),
          receipt: receipt.receipt,
        });
      }
    }
  }

  return {
    updates,
    revalidated: [...revalidatedSet],
    pending: [...pendingToolsByKey.values()],
    matchedRowReceipts,
  };
}

/** Bounded native keyset; split and legacy-inline calls share the same codec.
 * Only scalar metadata leaves SQL; no tool output or synthetic text is read. */
export function scanDeliveries(
  db: Pick<DatabaseSync, "prepare">,
  parentID: string,
  cursor: string,
  limit: number,
  witness?: DeliveryWitness,
): DeliveryScan {
  const parent = ids.decode(parentID);
  const [seq, ordinal] = cursor
    ? parseJson(cursor) as [number, number]
    : [-1, -2];
  const keys = witness
    ? db.prepare("SELECT seq FROM session_message WHERE session_id=? AND id=?")
      .all(parent, witness.id)
    : db.prepare(
      `SELECT seq,type FROM session_message WHERE session_id=? AND seq${
        ordinal === Number.MAX_SAFE_INTEGER ? ">" : ">="
      }? ORDER BY seq LIMIT ?`,
    ).all(parent, seq, limit);
  if (!keys.length) {
    return {
      updates: [],
      complete: true,
      cursor,
      ...(witness ? { witnessOutcome: "missing" as const } : {}),
    };
  }
  const upper = Number(keys.at(-1)!.seq);
  const { split, receiptBound: hasEventBound } = deliverySchema(db);
  const rows = db.prepare(
    `WITH bounded AS (SELECT * FROM session_message WHERE session_id=? AND seq>=? AND seq<=?), ${
      deliveryCandidatesSql(split, hasEventBound)
    } SELECT * FROM candidates WHERE ${
      witness ? "receipt=?" : "(seq,ordinal)>(?,?)"
    } ORDER BY seq,ordinal LIMIT ?`,
  )
    .all(
      parent,
      Number(keys[0].seq),
      upper,
      ...(split ? [parent] : []),
      ...(witness
        ? [
          witness.call !== undefined
            ? `${witness.id}:${witness.call}`
            : witness.id,
        ]
        : [seq, ordinal]),
      limit,
    );
  const { updates, revalidated, pending } = joinDeliveryCandidates(
    db,
    parentID,
    parent,
    rows,
  );
  if (witness?.call !== undefined && rows.length === 0) {
    pending.push({ id: "", receipt: `${witness.id}:${witness.call}` });
  }
  const complete = keys.length < limit && rows.length < limit;
  const tailType = witness ? undefined : String(keys.at(-1)!.type);
  const last = rows.at(-1);
  const nextCursor = witness
    ? JSON.stringify([upper, Number.MAX_SAFE_INTEGER])
    : nextScanCursor(
      upper,
      complete,
      tailType,
      last ? { seq: last.seq, ordinal: last.ordinal } : undefined,
      limit,
      rows.length,
    );
  const witnessOutcome = witness
    ? classifyWitnessOutcome({
      keysFound: keys.length,
      updatesFound: updates.length,
      pendingFound: pending.length,
      hasCall: witness.call !== undefined,
      rowsFound: rows.length,
    })
    : undefined;
  return {
    updates,
    ...(revalidated.length ? { revalidated } : {}),
    ...(pending.length ? { pending } : {}),
    ...(witnessOutcome ? { witnessOutcome } : {}),
    complete,
    cursor: nextCursor,
  };
}

/** Re-evaluate a bounded batch of durable pending (run_id IS NULL) receipts
 * in O(k) primary-key lookups without rewinding the parent's scan cursor. */
export function scanPendingDeliveries(
  db: Pick<DatabaseSync, "prepare">,
  parentID: string,
  receipts: readonly string[],
): DeliveryScan {
  if (!receipts.length) return { updates: [], complete: true, cursor: "" };
  const parent = ids.decode(parentID);
  const messageIDs = [...new Set(receipts.map(receiptMessageID))];
  const { split, receiptBound: hasEventBound } = deliverySchema(db);
  const rows = db.prepare(
    `WITH bounded AS (
      SELECT m.* FROM json_each(?) w
      JOIN session_message m ON m.id=w.value
      WHERE m.session_id=?
    ), ${
      deliveryCandidatesSql(split, hasEventBound)
    } SELECT * FROM candidates WHERE receipt IN (SELECT value FROM json_each(?)) ORDER BY seq,ordinal`,
  ).all(
    JSON.stringify(messageIDs),
    parent,
    ...(split ? [parent] : []),
    JSON.stringify(receipts),
  );
  const { updates, revalidated, pending, matchedRowReceipts } =
    joinDeliveryCandidates(db, parentID, parent, rows);
  const seen = new Set([
    ...updates.map((u) => u.delivered.receipt),
    ...pending.map((p) => p.receipt),
  ]);
  const unresolved = receipts.filter((r) => !seen.has(r));
  const dropped: string[] = [];
  const missingRowReceipts: string[] = [];
  for (const r of unresolved) {
    if (matchedRowReceipts.has(r)) dropped.push(r);
    else missingRowReceipts.push(r);
  }
  if (missingRowReceipts.length) {
    const missingMsgIDs = [
      ...new Set(missingRowReceipts.map(receiptMessageID)),
    ];
    const statusRows = db.prepare(
      `SELECT m.id,
        EXISTS(
          SELECT 1 FROM session_message n
          WHERE n.session_id = m.session_id AND n.seq > m.seq
            AND (n.type = 'idle' OR ${turnAnchorSQL("n")})
        ) AS closed
      FROM json_each(?) w
      JOIN session_message m ON m.id = w.value
      WHERE m.session_id = ?`,
    ).all(JSON.stringify(missingMsgIDs), parent);
    const msgStatus = new Map<string, { closed: boolean }>(
      statusRows.map((
        row,
      ) => [String(row.id), { closed: Number(row.closed) === 1 }]),
    );
    for (const r of missingRowReceipts) {
      if (
        classifyMissingPendingReceipt(r, msgStatus.get(receiptMessageID(r))) ===
          "pending"
      ) {
        pending.push({ id: "", receipt: r });
      } else {
        dropped.push(r);
      }
    }
  }
  return {
    updates,
    ...(revalidated.length ? { revalidated } : {}),
    ...(pending.length ? { pending } : {}),
    ...(dropped.length ? { dropped } : {}),
    complete: true,
    cursor: "",
  };
}
