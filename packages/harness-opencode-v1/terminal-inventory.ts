// SPDX-License-Identifier: LGPL-3.0-only
import type { ReaderReportInput, SessionID } from "@otk/contract";
import type { DigestNativeDb } from "./digest-db.ts";
import { sessionFact } from "./report-facts.ts";

type TerminalRows = ReturnType<DigestNativeDb["terminals"]>;

/** One source-proven positive terminal scan. Missing rows do not imply deletion. */
export class TerminalInventory {
  readonly #queried = new Set<string>();
  readonly #ancestors = new Set<string>();
  readonly #terminalIDs = new Set<SessionID>();
  #after = "";
  #done = false;
  #deferred?: TerminalRows;

  constructor(readonly source: Pick<DigestNativeDb, "terminals" | "lookup">) {}

  scan(limit: number): { done: boolean; report?: ReaderReportInput } {
    if (this.#ancestors.size) {
      const keys: string[] = [];
      for (const id of this.#ancestors) {
        this.#ancestors.delete(id);
        this.#queried.add(id);
        keys.push(id);
        if (keys.length === limit) break;
      }
      const rows = this.source.lookup(keys);
      this.#discoverParents(rows);
      return { done: false, report: { sessions: rows.map(sessionFact) } };
    }
    if (this.#deferred) {
      const rows = this.#deferred;
      this.#deferred = undefined;
      return { done: false, report: { sessions: rows.map(sessionFact) } };
    }
    if (this.#done) {
      return {
        done: true,
        report: {
          complete: {
            scope: { kind: "terminals" },
            ids: [...this.#terminalIDs],
            authority: "current",
          },
        },
      };
    }
    const rows = this.source.terminals(this.#after, limit);
    this.#after = rows.at(-1)?.id ?? this.#after;
    this.#done = rows.length < limit;
    for (const row of rows) {
      this.#terminalIDs.add(row.id as SessionID);
      this.#queried.add(row.id);
    }
    this.#discoverParents(rows);
    if (this.#ancestors.size) {
      this.#deferred = rows;
      return { done: false };
    }
    return { done: false, report: { sessions: rows.map(sessionFact) } };
  }

  #discoverParents(rows: readonly TerminalRows[number][]): void {
    for (const row of rows) {
      if (row.parentID && !this.#queried.has(row.parentID)) {
        this.#ancestors.add(row.parentID);
      }
    }
  }
}
