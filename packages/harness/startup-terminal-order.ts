// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexMetadata, SessionMetadata } from "@otk/protocol";
import { latestTerminal } from "@otk/protocol";
import { runServingTurn } from "./serving-turn.ts";

type CurrentRow = Pick<IndexMetadata, "parentID" | "deleted" | "activity">;

export function isAheadInScan(
  id: string,
  tail: string,
  order: "asc" | "desc" = "asc",
): boolean {
  return order === "desc" ? id < tail : id > tail;
}

/** Order a terminal keyset page without turning ancestry into catalog demand.
 * Only a row from the terminal scan or the equivalent keyed read can publish. */
export class StartupTerminalOrder {
  #advanced = new Map<string, SessionMetadata>();
  #unavailable = new Set<string>();

  constructor(
    readonly ports: {
      order?: "asc" | "desc";
      current(): boolean;
      snapshot(id: string): CurrentRow | undefined;
      read?(keys: string[]): Promise<readonly SessionMetadata[]>;
      batch: number;
      signal: AbortSignal;
    },
  ) {}

  async page(rows: readonly SessionMetadata[]): Promise<SessionMetadata[]> {
    const {
      order: scanOrder = "asc",
      current,
      snapshot,
      read,
      batch,
      signal,
    } = this.ports;
    signal.throwIfAborted();
    if (!current() || !rows.length) return [];
    const tail = rows.at(-1)!.id;
    const parent = (row: SessionMetadata) => {
      const live = snapshot(row.id);
      return live ? live.deleted ? undefined : live.parentID : row.parentID;
    };
    const page = await runServingTurn(() => {
      if (!current()) return;
      const original = new Map(rows.map((row) => [row.id, row]));
      const candidates = new Map(original);
      const published = new Set<string>();
      for (const row of rows) {
        const ahead = this.#advanced.get(row.id);
        this.#advanced.delete(row.id);
        this.#unavailable.delete(row.id);
        const live = snapshot(row.id);
        if (
          live?.deleted || (ahead && live &&
            JSON.stringify(row) === JSON.stringify(ahead) &&
            JSON.stringify(latestTerminal(live.activity, row.activity)) ===
              JSON.stringify(latestTerminal(live.activity)))
        ) published.add(row.id);
      }
      return {
        original,
        candidates,
        published,
        frontier: rows.filter(({ id }) => !published.has(id)),
      };
    }, signal);
    if (!page) return [];
    const { original, candidates, published } = page;

    if (read) {
      let frontier = page.frontier;
      while (frontier.length) {
        const wanted = await runServingTurn(() => {
          if (!current()) return [];
          const keys = new Set<string>();
          for (const row of frontier) {
            const id = parent(row);
            // Keys at/before the scan tail already had their chance (or are in
            // this page). An indexed parent already supplies its own topology.
            if (
              id && isAheadInScan(id, tail, scanOrder) && !candidates.has(id) &&
              !snapshot(id) && !this.#advanced.has(id) &&
              !this.#unavailable.has(id)
            ) keys.add(id);
          }
          return [...keys];
        }, signal);
        frontier = [];
        for (let at = 0; at < wanted.length; at += batch) {
          if (!current()) return [];
          const requested = new Set(wanted.slice(at, at + batch));
          const found = await read([...requested]);
          await runServingTurn(() => {
            if (!current()) return;
            for (const row of found) {
              if (!requested.delete(row.id)) continue;
              if (!row.activity?.terminal || snapshot(row.id)) continue;
              candidates.set(row.id, row);
              frontier.push(row);
            }
            for (const id of requested) this.#unavailable.add(id);
          }, signal);
        }
      }
    }

    const order = this.#postorder(
      rows,
      parent,
      original,
      candidates,
      published,
    );
    const turn = 2 * Math.max(rows.length, batch);
    while (current()) {
      const step = await runServingTurn(function orderTerminalSlice() {
        if (!current()) return;
        for (let work = 0; work <= turn; work++) {
          const next = order.next();
          if (next.done) return next;
        }
        return "more" as const;
      }, signal);
      if (step !== "more") return step?.value ?? [];
    }
    return [];
  }

  // Iterative postorder on real parent links (not IDs). Visits on the
  // current path stop cycles; native edges are never altered or fabricated.
  *#postorder(
    rows: readonly SessionMetadata[],
    parent: (row: SessionMetadata) => string | undefined,
    original: ReadonlyMap<string, SessionMetadata>,
    candidates: ReadonlyMap<string, SessionMetadata>,
    published: ReadonlySet<string>,
  ): Generator<void, SessionMetadata[], void> {
    const { snapshot } = this.ports;
    const result: SessionMetadata[] = [];
    const visited = new Set(published);
    for (const row of rows) {
      const path: SessionMetadata[] = [];
      let next: SessionMetadata | undefined = row;
      while (next && !visited.has(next.id)) {
        visited.add(next.id);
        const live = snapshot(next.id);
        if (live?.deleted || live && !original.has(next.id)) break;
        path.push(next);
        const id = parent(next);
        next = id ? candidates.get(id) : undefined;
        yield;
      }
      while (path.length) {
        const candidate = path.pop()!;
        const live = snapshot(candidate.id);
        const scanned = original.has(candidate.id);
        if (!live?.deleted && (scanned || !live)) {
          result.push(candidate);
          if (!scanned) this.#advanced.set(candidate.id, candidate);
        }
        yield;
      }
    }
    return result;
  }
}
