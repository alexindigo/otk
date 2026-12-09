// SPDX-License-Identifier: LGPL-3.0-only
import { resolve } from "@std/path";
import { OtkDb, type StoreWrite } from "../db.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { mergeRecords, MetadataChanges, validateKey } from "./metadata.ts";
export const FRECENCY_RETENTION = 1000;

/** The frecency feature owns its schema versions independently of preferences. */
export const frecencyMigrations: FeatureMigrations = {
  feature: "frecency",
  migrations: [
    {
      version: 1,
      sql: new URL("./migrations/frecency/001.sql", import.meta.url),
    },
  ],
};

/** Stored frequency score and last-use time; decay belongs to the consumer. */
export type FrecencyEntry = {
  path: string;
  score: number;
  last: number;
};
export type FrecencyChange = {
  directory: string;
  upsert: FrecencyEntry[];
  remove: string[];
};

/** Application-specific error construction for invalid path keys. */
export interface FrecencyOptions {
  readonly invalid: () => Error;
  readonly maxLength: number;
}

function key(value: string, options: FrecencyOptions): string {
  return validateKey(value, { ...options, blank: true });
}
/** Canonical path persistence with a global 1000-entry bound. */
export class Frecency extends MetadataChanges<FrecencyChange> {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(source: OtkDb | StoreQueries, readonly options: FrecencyOptions) {
    const writer = source instanceof OtkDb ? source : undefined;
    super(writer);
    this.#writer = writer;
    this.#queries = source instanceof OtkDb
      ? connectionReadQueries(source.connection)
      : source;
  }
  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use the durable worker to write frecency");
    }
    return this.#writer;
  }
  publishCommitted(change: FrecencyChange): void {
    if (this.#writer) {
      throw new Error("Direct frecency publishes in its transaction");
    }
    this.changed(change);
  }
  protected override changeKey(value: FrecencyChange): string {
    return value.directory;
  }
  protected override mergeChanges(
    before: FrecencyChange,
    after: FrecencyChange,
  ): FrecencyChange {
    return {
      directory: after.directory,
      ...mergeRecords(before, after, (entry) => entry.path),
    };
  }
  #key(value: string): string {
    return key(value, this.options);
  }
  list(directory: string): FrecencyEntry[] {
    return this.#queries.all(
      "SELECT path,score,last FROM frecency WHERE directory=? ORDER BY last DESC,rowid DESC LIMIT ?",
      this.#key(resolve(this.#key(directory))),
      FRECENCY_RETENTION,
    ).map((
      row,
    ) => ({
      path: String(row.path),
      score: Number(row.score),
      last: Number(row.last),
    }));
  }
  bump(directory: string, path: string, tx?: StoreWrite): number {
    return this.bumpWithChanges(directory, path, tx).time;
  }
  /** The acknowledgement includes the same per-directory patch as one bump. */
  bumpWithChanges(
    directory: string,
    path: string,
    tx?: StoreWrite,
  ): { time: number; changes: FrecencyChange[] } {
    return this.db.write((scope) => {
      const time = Date.now();
      const canonicalDirectory = this.#key(resolve(this.#key(directory)));
      const canonicalPath = this.#key(
        resolve(canonicalDirectory, this.#key(path)),
      );
      const row = this.db.connection.prepare(
        "INSERT INTO frecency(directory,path,score,last) VALUES(?,?,1,?) ON CONFLICT(directory,path) DO UPDATE SET score=frecency.score+1,last=excluded.last RETURNING score,last",
      ).get(canonicalDirectory, canonicalPath, time)!;
      const changed: FrecencyChange = {
        directory: canonicalDirectory,
        upsert: [{
          path: canonicalPath,
          score: Number(row.score),
          last: Number(row.last),
        }],
        remove: [],
      };
      this.changed(changed, scope);
      const changes = [changed];
      const removed = this.db.connection.prepare(
        "DELETE FROM frecency WHERE rowid NOT IN (SELECT rowid FROM frecency ORDER BY last DESC,rowid DESC LIMIT ?) RETURNING directory,path",
      ).all(FRECENCY_RETENTION);
      const directories = new Map<string, string[]>();
      for (const row of removed) {
        const directory = String(row.directory),
          paths = directories.get(directory) ?? [];
        paths.push(String(row.path));
        directories.set(directory, paths);
      }
      for (const [directory, paths] of directories) {
        const removal = { directory, upsert: [], remove: paths };
        this.changed(removal, scope);
        if (directory === canonicalDirectory) {
          changes[0] = this.mergeChanges(changed, removal);
        } else {
          changes.push(removal);
        }
      }
      return { time, changes };
    }, tx);
  }
}
