// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "./db.ts";

/** Post-commit delivery is independent of mutation success and other observers. */
export class Changes<T> {
  #listeners = new Set<(value: T) => void>();
  #report: (error: unknown) => void;
  constructor(private readonly changesDb?: OtkDb) {
    const db = changesDb;
    this.#report = db
      ? (error) => db.observerError(error)
      : (error) => console.error("Store observer failed", error);
  }
  listen(listener: (value: T) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  protected changed(value: T, tx?: StoreWrite): void {
    if (tx !== undefined) {
      const snapshot = structuredClone(value);
      this.queueMetadata(tx, () => this.changed(snapshot));
      return;
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(structuredClone(value));
      } catch (error) {
        try {
          this.#report(error);
        } catch (reportError) {
          console.error(
            "Store observer reporting failed",
            new AggregateError([
              error,
              reportError,
            ]),
          );
        }
      }
    }
  }
  protected queueMetadata(tx: StoreWrite, publish: () => void): void {
    if (!this.changesDb) throw new Error("A WAL projection has no write scope");
    this.changesDb.afterCommit(tx, publish);
  }
}
