// SPDX-License-Identifier: LGPL-3.0-only
import type { FeatureMigrations } from "./migrations.ts";
import { SqliteDb, type SqliteOptions } from "./sqlite.ts";
declare const writeScope: unique symbol;
/** Opaque capability valid only during one synchronous OtkDb.write callback. */
export interface StoreWrite {
  readonly [writeScope]: true;
}

/** Disk-backed SQLite connection with caller-composed feature migrations. */
export class OtkDb extends SqliteDb {
  #scope?: StoreWrite;
  #publish: (() => void)[] = [];
  #rollback: (() => void)[] = [];
  constructor(
    readonly statePath: string,
    migrations: readonly FeatureMigrations[],
    options: SqliteOptions,
  ) {
    super(statePath, "otk.db", migrations, {
      ...options,
      backgroundCheckpoint: options.backgroundCheckpoint ?? true,
    });
  }
  /** Join only an explicitly supplied scope; an omitted scope always starts a write. */
  write<T>(run: (tx: StoreWrite) => T, tx?: StoreWrite): T {
    if (tx !== undefined) {
      this.#validate(tx);
      return this.#sync(run, tx);
    }
    const scope = Object.freeze({}) as StoreWrite;
    const publish: (() => void)[] = [];
    const rollback: (() => void)[] = [];
    let result: T;
    try {
      result = this.transaction(() => {
        this.#scope = scope;
        this.#publish = publish;
        this.#rollback = rollback;
        try {
          return this.#sync(run, scope);
        } finally {
          this.#scope = undefined;
          this.#publish = [];
          this.#rollback = [];
        }
      });
    } catch (error) {
      for (const undo of rollback) {
        try {
          undo();
        } catch (undoError) {
          try {
            this.observerError(undoError);
          } catch (reportError) {
            console.error(
              "Store rollback cleanup failed",
              new AggregateError([undoError, reportError]),
            );
          }
        }
      }
      throw error;
    }
    for (const notify of publish) {
      try {
        notify();
      } catch (error) {
        try {
          this.observerError(error);
        } catch (reportError) {
          console.error(
            "Store observer reporting failed",
            new AggregateError([error, reportError]),
          );
        }
      }
    }
    return result;
  }
  afterCommit(tx: StoreWrite, publish: () => void): void {
    this.#validate(tx);
    this.#publish.push(publish);
  }
  /** True while this connection is inside an active OtkDb.write transaction. */
  get inWrite(): boolean {
    return this.#scope !== undefined;
  }
  /** Run `onCommit` after the active write commits, or immediately when no
   * write is open. On rollback, `onRollback` runs instead and `onCommit` is
   * discarded. */
  afterCurrentWrite(onCommit: () => void, onRollback?: () => void): void {
    if (this.#scope !== undefined) {
      this.#publish.push(onCommit);
      if (onRollback) this.#rollback.push(onRollback);
      return;
    }
    onCommit();
  }
  #validate(tx: StoreWrite): void {
    if (this.#scope === undefined || tx !== this.#scope) {
      throw new Error("Invalid or expired store write scope");
    }
  }
  #sync<T>(run: (tx: StoreWrite) => T, tx: StoreWrite): T {
    const result = run(tx);
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      "then" in result
    ) {
      throw new TypeError("Store writes must be synchronous");
    }
    return result;
  }
}
