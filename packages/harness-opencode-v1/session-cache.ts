// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFact } from "@otk/contract";
import type { mapIndex } from "./map.ts";

type SessionMetadata = ReturnType<typeof mapIndex>;

/** The adapter remembers native observations, not OTK's projected counters. */
export class V1SessionCache {
  #rows = new Map<string, { row: SessionMetadata; fact: SessionFact }>();

  remember(row: SessionMetadata, fact: SessionFact): void {
    this.#rows.set(row.id, structuredClone({ row, fact }));
  }

  row(id: string): SessionMetadata | undefined {
    return structuredClone(this.#rows.get(id)?.row);
  }

  fact(id: string): SessionFact | undefined {
    return structuredClone(this.#rows.get(id)?.fact);
  }

  *entries(): IterableIterator<SessionMetadata> {
    for (const { row } of this.#rows.values()) yield structuredClone(row);
  }

  *ancestors(id: string): IterableIterator<string> {
    const seen = new Set([id]);
    let parent = this.#rows.get(id)?.row.parentID;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      yield parent;
      parent = this.#rows.get(parent)?.row.parentID;
    }
  }

  remove(id: string): void {
    this.#rows.delete(id);
  }

  clear(): void {
    this.#rows.clear();
  }
}
