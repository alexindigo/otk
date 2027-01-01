// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type { DeliveryReceiptFact } from "@otk/contract";

export interface DeliveryScalar {
  id: string;
  delivered: Omit<DeliveryReceiptFact, "parentID"> & { parentID: string };
}
export interface PendingDeliveryReceipt {
  id: string;
  receipt: string;
}
export type WitnessOutcome =
  | "missing"
  | "non_delivery"
  | "joined"
  | "pending";
export type DeliveryScanIntent = "check" | "tail" | "full";

export interface DeliveryScan {
  cursor: string;
  complete: boolean;
  updates: DeliveryScalar[];
  /** Stronger receipt evidence can rule out a previous join. */
  revalidated?: readonly string[];
  /** Unjoined subagent receipts or non-terminal in-progress tool calls. */
  pending?: readonly PendingDeliveryReceipt[];
  /** Previously pending receipts that disappeared or reached a terminal non-delivery state. */
  dropped?: readonly string[];
  /** Explicit classification for single-witness scans. */
  witnessOutcome?: WitnessOutcome;
}
export interface DeliveryPage {
  updates: DeliveryScalar[];
  reset?: boolean;
  invalidated?: string[];
  after?: string;
  /** Explicit classification for single-witness record() calls. */
  witnessOutcome?: WitnessOutcome;
}
export interface DeliveryScanRow {
  source: unknown;
  revision: unknown;
  cursor: unknown;
  complete: unknown;
}
export interface DeliveryStepPlan {
  mode:
    | "replay"
    | "pending"
    | "pending_before_tail"
    | "resume"
    | "tail"
    | "full";
  cursor: string;
  reset: boolean;
  clearRows: boolean;
  pendingAfter?: string;
}

const PENDING_PREFIX = "pending:";
const PENDING_TAIL_PREFIX = "pending-tail:";

/** Normalize explicit intent or legacy refresh/full flags to one ScanIntent. */
export function resolveScanIntent(
  input: { intent?: DeliveryScanIntent; refresh?: boolean; full?: boolean },
): DeliveryScanIntent {
  if (input.intent) return input.intent;
  if (input.full) return "full";
  if (input.refresh) return "tail";
  return "check";
}

/** Decide the single bounded (<= limit) operation for DeliveryIndex.step.
 * Never combines pending re-evaluation and tail cursor scanning in one step. */
export function decideDeliveryStep(
  stored: DeliveryScanRow | undefined,
  source: string,
  revision: number,
  input: {
    after?: string;
    intent?: DeliveryScanIntent;
    refresh?: boolean;
    full?: boolean;
  },
  hasPending = false,
): DeliveryStepPlan {
  const sourceChanged = !!stored && stored.source !== source;
  if (!stored || sourceChanged) {
    return { mode: "full", cursor: "", reset: true, clearRows: sourceChanged };
  }
  const intent = resolveScanIntent(input);
  if (input.after === undefined && intent === "full") {
    return { mode: "full", cursor: "", reset: true, clearRows: false };
  }
  if (input.after?.startsWith(PENDING_TAIL_PREFIX)) {
    return {
      mode: "pending_before_tail",
      cursor: String(stored.cursor),
      reset: false,
      clearRows: false,
      pendingAfter: input.after.slice(PENDING_TAIL_PREFIX.length),
    };
  }
  if (input.after === "tail") {
    return {
      mode: "tail",
      cursor: String(stored.cursor),
      reset: false,
      clearRows: false,
    };
  }
  if (input.after?.startsWith(PENDING_PREFIX)) {
    return {
      mode: "pending",
      cursor: "",
      reset: false,
      clearRows: false,
      pendingAfter: input.after.slice(PENDING_PREFIX.length),
    };
  }
  if (!stored.complete) {
    return {
      mode: "resume",
      cursor: String(stored.cursor),
      reset: false,
      clearRows: false,
    };
  }
  if (
    input.after === undefined &&
    (stored.revision !== revision || intent === "tail")
  ) {
    if (hasPending) {
      return {
        mode: "pending_before_tail",
        cursor: String(stored.cursor),
        reset: true,
        clearRows: false,
        pendingAfter: "",
      };
    }
    return {
      mode: "tail",
      cursor: String(stored.cursor),
      reset: true,
      clearRows: false,
    };
  }
  if (input.after === undefined && hasPending) {
    return {
      mode: "pending",
      cursor: "",
      reset: false,
      clearRows: false,
      pendingAfter: "",
    };
  }
  return { mode: "replay", cursor: "", reset: false, clearRows: false };
}

/** Rebuildable scalar index for receipts proved from V2's native storage. */
export class DeliveryIndex {
  constructor(
    readonly sql: Pick<DatabaseSync, "prepare">,
    readonly table: string,
    readonly transaction: <T>(run: () => T) => T,
    readonly limit: number,
    /** Called inside the index transaction, where a reader may persist revocations. */
    readonly revoke?: (ids: readonly string[]) => void,
  ) {
    if (!/^[a-z][a-z0-9_]*$/.test(table)) {
      throw new TypeError("Invalid delivery namespace");
    }
  }
  /** Commit the exact native receipt without consuming or rewinding scan credit. */
  record(
    parentID: string,
    source: string,
    revision: number,
    page: DeliveryScan,
  ): DeliveryPage {
    const outcome = page.witnessOutcome
      ? { witnessOutcome: page.witnessOutcome }
      : {};
    if (
      !page.updates.length && !page.revalidated?.length && !page.pending?.length
    ) {
      return { updates: [], ...outcome };
    }
    const table = this.table;
    return this.transaction(() => {
      const stored = this.sql.prepare(
        `SELECT source FROM ${table}_scan WHERE parent_id=?`,
      ).get(parentID);
      const reset = stored?.source !== source;
      if (reset) {
        this.sql.prepare(`DELETE FROM ${table} WHERE parent_id=?`).run(
          parentID,
        );
        this.sql.prepare(
          `INSERT INTO ${table}_scan(parent_id,source,revision,cursor,complete) VALUES(?,?,?,'',0) ON CONFLICT(parent_id) DO UPDATE SET source=excluded.source,revision=excluded.revision,cursor='',complete=0`,
        ).run(parentID, source, revision);
      }
      return {
        updates: page.updates,
        reset,
        invalidated: this.#write(parentID, page),
        ...outcome,
      };
    });
  }
  #hasPending(parentID: string): boolean {
    return this.sql.prepare(
      `SELECT 1 FROM ${this.table} WHERE parent_id=? AND run_id IS NULL LIMIT 1`,
    ).get(parentID) !== undefined;
  }
  #pendingReceipts(parentID: string, after: string, limit: number): string[] {
    return this.sql.prepare(
      `SELECT receipt FROM ${this.table} WHERE parent_id=? AND run_id IS NULL AND receipt>? ORDER BY receipt LIMIT ?`,
    ).all(parentID, after, limit).map((row) => String(row.receipt));
  }
  step(
    input: {
      parentID: string;
      after?: string;
      refresh?: boolean;
      full?: boolean;
      intent?: DeliveryScanIntent;
    },
    source: string,
    revision: number,
    scan: (cursor: string) => DeliveryScan,
    recheckPending?: (receipts: readonly string[]) => DeliveryScan,
  ): DeliveryPage {
    const table = this.table;
    const stored = this.sql.prepare(
      `SELECT * FROM ${table}_scan WHERE parent_id=?`,
    ).get(input.parentID) as DeliveryScanRow | undefined;
    const hasPending = recheckPending !== undefined &&
      input.after === undefined &&
      this.#hasPending(input.parentID);
    let plan = decideDeliveryStep(stored, source, revision, input, hasPending);
    if (plan.mode === "pending_before_tail") {
      const batch = recheckPending
        ? this.#pendingReceipts(
          input.parentID,
          plan.pendingAfter ?? "",
          this.limit,
        )
        : [];
      if (batch.length > 0 && recheckPending) {
        const rechecked = recheckPending(batch);
        const invalidated = this.transaction(() =>
          this.#write(input.parentID, rechecked)
        );
        return {
          updates: rechecked.updates,
          reset: plan.reset,
          ...(invalidated.length ? { invalidated } : {}),
          after: batch.length === this.limit
            ? `${PENDING_TAIL_PREFIX}${batch.at(-1)!}`
            : "tail",
        };
      }
      plan = {
        mode: "tail",
        cursor: plan.cursor,
        reset: plan.reset,
        clearRows: false,
      };
    }
    if (plan.mode === "pending") {
      const batch = recheckPending
        ? this.#pendingReceipts(
          input.parentID,
          plan.pendingAfter ?? "",
          this.limit,
        )
        : [];
      if (batch.length > 0 && recheckPending) {
        const rechecked = recheckPending(batch);
        const invalidated = this.transaction(() =>
          this.#write(input.parentID, rechecked)
        );
        return {
          updates: rechecked.updates,
          ...(invalidated.length ? { invalidated } : {}),
          after: batch.length === this.limit
            ? `${PENDING_PREFIX}${batch.at(-1)!}`
            : "scan",
        };
      }
      if (stored && !stored.complete) {
        plan = {
          mode: "resume",
          cursor: String(stored.cursor),
          reset: false,
          clearRows: false,
        };
      } else {
        plan = { mode: "replay", cursor: "", reset: false, clearRows: false };
      }
    }
    if (
      plan.mode === "full" || plan.mode === "resume" || plan.mode === "tail"
    ) {
      const checkPendingAfter = plan.mode === "resume" ||
        (plan.mode === "full" && !plan.clearRows);
      const hadPendingBefore = checkPendingAfter &&
        recheckPending !== undefined &&
        this.#hasPending(input.parentID);
      const page = scan(plan.cursor);
      const invalidated = this.transaction(() => {
        if (plan.clearRows) {
          this.sql.prepare(`DELETE FROM ${table} WHERE parent_id=?`).run(
            input.parentID,
          );
        }
        const invalidated = this.#write(input.parentID, page);
        this.sql.prepare(
          `INSERT INTO ${table}_scan(parent_id,source,revision,cursor,complete) VALUES(?,?,?,?,?) ON CONFLICT(parent_id) DO UPDATE SET source=excluded.source,revision=excluded.revision,cursor=excluded.cursor,complete=excluded.complete`,
        ).run(
          input.parentID,
          source,
          plan.mode === "resume" ? Number(stored!.revision) : revision,
          page.cursor,
          Number(page.complete),
        );
        return invalidated;
      });
      const after = checkPendingAfter && page.complete && hadPendingBefore
        ? PENDING_PREFIX
        : "scan";
      return {
        updates: page.updates,
        reset: plan.reset,
        ...(invalidated.length ? { invalidated } : {}),
        after,
      };
    }
    const replayAfter = input.after === undefined ||
        input.after === "scan" ||
        input.after === "tail" ||
        input.after.startsWith(PENDING_PREFIX) ||
        input.after.startsWith(PENDING_TAIL_PREFIX)
      ? ""
      : input.after;
    const rows = this.sql.prepare(
      `SELECT child_id,terminal,receipt,run_id FROM ${table} d WHERE parent_id=? AND child_id>? AND run_id IS NOT NULL
       AND receipt=(SELECT receipt FROM ${table} WHERE parent_id=d.parent_id AND child_id=d.child_id AND run_id IS NOT NULL ORDER BY terminal DESC,run_id DESC,receipt LIMIT 1) ORDER BY child_id LIMIT ?`,
    ).all(
      input.parentID,
      replayAfter,
      this.limit,
    );
    return {
      updates: rows.map((row) => ({
        id: String(row.child_id),
        delivered: {
          parentID: input.parentID,
          receipt: String(row.receipt),
          terminal: Number(row.terminal),
          runID: String(row.run_id),
        },
      })),
      ...(rows.length === this.limit
        ? { after: String(rows.at(-1)!.child_id) }
        : {}),
    };
  }
  #write(parentID: string, page: DeliveryScan): string[] {
    const table = this.table;
    const revalidated = new Set(page.revalidated);
    const invalidated = new Set<string>();
    const displaced = this.sql.prepare(
      `SELECT child_id FROM ${table} WHERE parent_id=? AND receipt=? AND child_id<>? AND run_id IS NOT NULL`,
    );
    const write = this.sql.prepare(
      `INSERT INTO ${table}(parent_id,receipt,child_id,terminal,run_id) VALUES(?,?,?,?,?) ON CONFLICT(parent_id,receipt) DO UPDATE SET child_id=excluded.child_id,terminal=excluded.terminal,run_id=excluded.run_id WHERE ${table}.run_id IS NULL OR (? AND (${table}.child_id<>excluded.child_id OR ${table}.terminal<>excluded.terminal OR ${table}.run_id<>excluded.run_id))`,
    );
    for (const { id, delivered } of page.updates) {
      const proven = revalidated.delete(delivered.receipt);
      const previous = proven
        ? displaced.get(parentID, delivered.receipt, id)
        : undefined;
      const result = write.run(
        parentID,
        delivered.receipt,
        id,
        delivered.terminal,
        delivered.runID ?? null,
        Number(proven),
      );
      if (result.changes && typeof previous?.child_id === "string") {
        invalidated.add(previous.child_id);
      }
    }
    // Stronger evidence can rule out an older join without proving a new one.
    for (const receipt of revalidated) {
      const row = this.sql.prepare(
        `UPDATE ${table} SET run_id=NULL WHERE parent_id=? AND receipt=? AND run_id IS NOT NULL RETURNING child_id`,
      ).get(parentID, receipt);
      if (typeof row?.child_id === "string") invalidated.add(row.child_id);
    }
    if (page.pending?.length) {
      const insertPending = this.sql.prepare(
        `INSERT OR IGNORE INTO ${table}(parent_id,receipt,child_id,terminal,run_id) VALUES(?,?,?,0,NULL)`,
      );
      for (const { id, receipt } of page.pending) {
        insertPending.run(parentID, receipt, id);
      }
    }
    if (page.dropped?.length) {
      const dropPending = this.sql.prepare(
        `DELETE FROM ${table} WHERE parent_id=? AND receipt=? AND run_id IS NULL`,
      );
      for (const receipt of page.dropped) {
        dropPending.run(parentID, receipt);
      }
    }
    const revoked = [...invalidated];
    if (revoked.length) this.revoke?.(revoked);
    return revoked;
  }
  /** Indexed child/run join, independent of native connection availability. */
  facts(
    ids: readonly string[],
    targets: Readonly<Record<string, { parentID: string; runID: string }>> = {},
    source?: string,
  ): DeliveryScalar[] {
    if (!ids.length) return [];
    return this.sql.prepare(
      `SELECT d.child_id,d.parent_id,d.receipt,d.terminal,d.run_id FROM json_each(?) wanted
       JOIN ${this.table} d ON d.rowid=(SELECT rowid FROM ${this.table}
          WHERE child_id=wanted.key AND run_id IS NOT NULL AND (wanted.type='null' OR
            (parent_id=json_extract(wanted.value,'$.parentID') AND run_id=json_extract(wanted.value,'$.runID')))
          ${
        source === undefined
          ? ""
          : `AND EXISTS (SELECT 1 FROM ${this.table}_scan s WHERE s.parent_id=${this.table}.parent_id AND s.source=?)`
      }
         ORDER BY terminal DESC,run_id DESC,receipt LIMIT 1)`,
    ).all(
      JSON.stringify(
        Object.fromEntries(ids.map((id) => [id, targets[id] ?? null])),
      ),
      ...(source === undefined ? [] : [source]),
    ).map((row) => ({
      id: String(row.child_id),
      delivered: {
        parentID: String(row.parent_id),
        receipt: String(row.receipt),
        terminal: Number(row.terminal),
        runID: String(row.run_id),
      },
    }));
  }
  retire(id: string): void {
    this.transaction(() => {
      this.sql.prepare(`DELETE FROM ${this.table} WHERE parent_id=?`).run(id);
      this.sql.prepare(`DELETE FROM ${this.table} WHERE child_id=?`).run(id);
      this.sql.prepare(`DELETE FROM ${this.table}_scan WHERE parent_id=?`).run(
        id,
      );
    });
  }

  /** Retire one bounded page before a reset can discard the affected keys. */
  retireParent(parentID: string): { invalidated: string[]; done: boolean } {
    const table = this.table;
    return this.transaction(() => {
      const rows = this.sql.prepare(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE parent_id=? ORDER BY receipt LIMIT ?) RETURNING child_id,run_id`,
      ).all(parentID, this.limit);
      const invalidated = [
        ...new Set(
          rows.flatMap((row) =>
            row.run_id == null ? [] : [String(row.child_id)]
          ),
        ),
      ];
      const done = rows.length < this.limit;
      if (done) {
        this.sql.prepare(`DELETE FROM ${table}_scan WHERE parent_id=?`).run(
          parentID,
        );
      }
      if (invalidated.length) this.revoke?.(invalidated);
      return { invalidated, done };
    });
  }
}
