// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { join, resolve } from "@std/path";
import { transaction } from "./transaction.ts";
import {
  type CheckpointConfig,
  type CheckpointDrainResult,
  type CheckpointWorkerError,
  DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  shouldSpawnCheckpointWorker,
  WalCheckpointController,
} from "./wal-checkpoint.ts";
import {
  processStorage,
  type StorageAvailability,
  type StorageConnection,
  StorageFailure,
  storageProblem,
} from "./availability.ts";
import {
  type FeatureMigrations,
  migrate,
  validateMigrations,
} from "./migrations.ts";
import {
  reclaimable,
  type ReclaimConfig,
  resolveReclaimConfig,
  selectIncrementalVacuum,
  SpaceReclaimer,
} from "./reclaim.ts";

export interface SqliteOptions {
  /** Zero is fail-fast: an external cooperative owner waits/retries lock readiness. */
  busyms: number;
  observerError?: (error: unknown) => void;
  /** The application owns diagnostic level and transport; stdout is a protocol. */
  diagnostic?: (message: string) => void;
  availability?: StorageAvailability;
  /** Off-thread WAL checkpoint worker (disables inline wal_autocheckpoint). */
  backgroundCheckpoint?: boolean;
  /** Optional threshold overrides for the background WAL checkpoint worker. */
  checkpoint?: Partial<CheckpointConfig>;
  /** Optional overrides for returning freed pages to the filesystem. */
  reclaim?: Partial<ReclaimConfig>;
}

export const FALLBACK_WAL_AUTOCHECKPOINT = 1000;

/** One transaction on an existing, externally managed SQLite database.
 * The caller supplies the schema-specific work; OTK applies no migrations. */
export function writeExistingDatabase(
  path: string,
  write: (db: Pick<DatabaseSync, "prepare">) => void,
): void {
  if (!Deno.lstatSync(path).isFile) {
    throw new Error("Expected an existing regular database file");
  }
  const busyTimeoutMs = 5000;
  using db = new DatabaseSync(path, { timeout: busyTimeoutMs });
  db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
  if (db.prepare("PRAGMA database_list").get()?.file !== path) {
    throw new Error("Opened database differs from the registered path");
  }
  transaction(db, () => write(db));
}

/** Sole use of an existing database for offline work, held until it is closed.
 * With a write-ahead log, as every OTK uses it, this fails at once while any
 * other connection is open. Without one an idle connection goes unnoticed, so
 * stop every other user first. The log is folded in, so the file alone holds
 * everything. Never open and close the same file another way meanwhile: that
 * would drop the lock. */
export function openExclusiveDatabase(path: string): DatabaseSync {
  if (!Deno.lstatSync(path).isFile) {
    throw new Error("Expected an existing regular database file");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL");
    // Leaving WAL needs every other connection gone. It comes first because an
    // exclusive connection would keep its rollback journal beside the file.
    db.exec("PRAGMA journal_mode=DELETE");
    db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
    const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (mode !== "delete") {
      throw new Error(`Expected journal_mode=delete, got ${mode}`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A new database for offline work, private from its first byte, in the format
 * that can return freed pages. The path must not exist. */
export function createOfflineDatabase(
  path: string,
  format: { pageSize: number; encoding: string },
): DatabaseSync {
  Deno.openSync(path, { createNew: true, write: true, mode: 0o600 }).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA page_size=${format.pageSize};
      PRAGMA encoding='${format.encoding}'; PRAGMA auto_vacuum=INCREMENTAL`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Restores inline SQLite WAL autocheckpointing when the worker fails. */
export function restoreWalAutocheckpoint(
  db: DatabaseSync,
  pages = FALLBACK_WAL_AUTOCHECKPOINT,
): boolean {
  try {
    db.exec(`PRAGMA wal_autocheckpoint=${pages}`);
    return true;
  } catch {
    return false;
  }
}

/** Routes checkpoint worker errors to availability, observerError and inline fallback. */
export function handleCheckpointWorkerFailure(
  failure: CheckpointWorkerError,
  target: {
    readonly path: string;
    readonly db: DatabaseSync;
    readonly closed: () => boolean;
    readonly storage: () => StorageConnection | undefined;
    readonly availability: StorageAvailability;
    readonly observerError: (error: unknown) => void;
  },
): void {
  if (!target.closed()) {
    restoreWalAutocheckpoint(target.db);
  }
  const problem = failure.problem ?? storageProblem(failure.error);
  const reported = problem
    ? new StorageFailure(
      problem,
      target.path,
      "checkpoint-worker",
      failure.error,
    )
    : failure.error;
  if (reported instanceof StorageFailure) {
    const connection = target.storage();
    if (connection) connection.failed(reported);
    else target.availability.failed(reported);
  }
  target.observerError(reported);
}

/** Dedicated writable connection for the off-thread WAL checkpoint worker. */
export function openCheckpointConnection(
  dbPath: string,
  busyms = 5000,
  journalSizeLimitBytes = DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
): DatabaseSync {
  if (!Number.isSafeInteger(busyms) || busyms < 0) {
    throw new TypeError("Invalid busyms");
  }
  if (
    !Number.isSafeInteger(journalSizeLimitBytes) || journalSizeLimitBytes < 0
  ) {
    throw new TypeError("Invalid journalSizeLimitBytes");
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      `PRAGMA busy_timeout=${busyms}; PRAGMA mmap_size=0; PRAGMA journal_size_limit=${journalSizeLimitBytes};`,
    );
    const modeRow = db.prepare("PRAGMA journal_mode").get() as
      | Record<string, unknown>
      | undefined;
    const mode = String(modeRow?.journal_mode ?? "").toLowerCase();
    if (mode !== "wal") {
      throw new Error(
        `Checkpoint worker expected journal_mode=wal, got ${mode}`,
      );
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
/** Bounded LRU of fixed SQL shapes. Unfinalized statements hold native memory
 * the JS heap does not account for, so each shape is prepared once per owner. */
export function cachedStatements(db: DatabaseSync, limit = 256): DatabaseSync {
  const statements = new Map<string, StatementSync>();
  // Resolve the class method per call; instance replacements wrap this cache.
  const native = (...args: unknown[]): StatementSync =>
    Reflect.apply(Object.getPrototypeOf(db).prepare, db, args);
  const prepare = (sql: string, ...options: unknown[]): StatementSync => {
    if (options.length) return native(sql, ...options);
    let statement = statements.get(sql);
    if (statement) statements.delete(sql);
    else {
      statement = native(sql);
      if (statements.size >= limit) {
        statements.delete(statements.keys().next().value!);
      }
    }
    statements.set(sql, statement);
    return statement;
  };
  return new Proxy(db, {
    get(target, key) {
      // An instance-level replacement (an observer) wraps this cache.
      if (key === "prepare" && !Object.hasOwn(target, key)) return prepare;
      if (key === "close") {
        return () => {
          statements.clear();
          target.close();
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
/** Connection mechanics only. Feature composition belongs to the caller. */
export class SqliteDb {
  readonly connection: DatabaseSync;
  readonly observerError: (error: unknown) => void;
  readonly availability: StorageAvailability;
  readonly #probeWrite: () => void;
  readonly #storage: StorageConnection;
  readonly #checkpointer?: WalCheckpointController;
  readonly #reclaimer?: SpaceReclaimer;
  #closed = false;
  constructor(
    statePath: string,
    filename: string,
    migrations: readonly FeatureMigrations[],
    options: SqliteOptions,
  ) {
    if (statePath === "") throw new TypeError("State path must not be empty");
    if (!/^[a-zA-Z0-9_-]+\.db$/.test(filename)) {
      throw new TypeError("Invalid database filename");
    }
    if (!Number.isSafeInteger(options.busyms) || options.busyms < 0) {
      throw new TypeError("Invalid SQLite busy timeout");
    }
    validateMigrations(migrations);
    this.observerError = options.observerError ??
      ((error) => console.error("Store observer failed after commit", error));
    const path = join(statePath, filename);
    this.availability = options.availability ?? processStorage;
    const owner = this.availability;
    const guard = <T>(operation: string, run: () => T): T => {
      try {
        return run();
      } catch (cause) {
        const problem = storageProblem(cause);
        if (!problem) throw cause;
        const error = cause instanceof StorageFailure
          ? cause
          : new StorageFailure(problem, path, operation, cause);
        if (this.#storage) this.#storage.failed(error);
        else owner.failed(error);
        throw error;
      }
    };
    guard(
      "directory",
      () => Deno.mkdirSync(statePath, { recursive: true, mode: 0o700 }),
    );
    const raw = guard("open", () => new DatabaseSync(path));
    const cached = cachedStatements(raw);
    const statements = new WeakMap<StatementSync, StatementSync>();
    const db = this.connection = new Proxy(cached, {
      get(target, key) {
        if (key === "prepare") {
          const prepare = target.prepare;
          return (sql: string, ...args: unknown[]) =>
            guard("prepare", () => {
              const statement: StatementSync = Reflect.apply(prepare, target, [
                sql,
                ...args,
              ]);
              let wrapped = statements.get(statement);
              if (!wrapped) {
                wrapped = new Proxy(statement, {
                  get(statement, method) {
                    const value = Reflect.get(statement, method, statement);
                    if (typeof value !== "function") return value;
                    return (...args: unknown[]) =>
                      guard(`statement.${String(method)}`, () => {
                        const result = Reflect.apply(value, statement, args);
                        // Iterator stepping can fail after prepare/iterate returned.
                        if (method !== "iterate") return result;
                        const iterator = result as IterableIterator<unknown>;
                        const watched: IterableIterator<unknown> = new Proxy(
                          iterator,
                          {
                            get(target, key) {
                              if (key === Symbol.iterator) return () => watched;
                              const value = Reflect.get(target, key, target);
                              return typeof value === "function"
                                ? (...args: unknown[]) =>
                                  guard(
                                    `statement.iterator.${String(key)}`,
                                    () => Reflect.apply(value, target, args),
                                  )
                                : value;
                            },
                          },
                        );
                        return watched;
                      });
                  },
                });
                statements.set(statement, wrapped);
              }
              return wrapped;
            });
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function"
          ? (...args: unknown[]) =>
            guard(String(key), () => Reflect.apply(value, target, args))
          : value;
      },
    });
    try {
      guard("permissions", () => Deno.chmodSync(path, 0o600));
      // Install the lock wait before WAL selection (concurrent first open).
      db.exec(`PRAGMA busy_timeout=${options.busyms}`);
      // WAL selection writes the first page.
      selectIncrementalVacuum(db);
      db.exec(
        `PRAGMA journal_mode=WAL; PRAGMA mmap_size=0; PRAGMA foreign_keys=ON`,
      );
      if (filename === "otk.db") db.exec("PRAGMA synchronous=NORMAL");
      migrate(db, migrations);
      const modeRow = db.prepare("PRAGMA journal_mode").get() as
        | Record<string, unknown>
        | undefined;
      const journalMode = String(modeRow?.journal_mode ?? "");
      if (
        shouldSpawnCheckpointWorker(
          path,
          journalMode,
          options.backgroundCheckpoint,
        )
      ) {
        db.exec("PRAGMA wal_autocheckpoint=0");
        this.#checkpointer = new WalCheckpointController(
          resolve(path),
          options.checkpoint,
          options.diagnostic,
          (failure) =>
            handleCheckpointWorkerFailure(failure, {
              path,
              db: raw,
              closed: () => this.#closed,
              storage: () => this.#storage,
              availability: this.availability,
              observerError: this.observerError,
            }),
        );
      }
      if (reclaimable(db)) {
        this.#reclaimer = new SpaceReclaimer(db, {
          config: resolveReclaimConfig(options.reclaim),
          available: () => !this.#storage.failure(),
          reclaimed: () => this.#checkpointer?.notifyCommit(),
          failed: this.observerError,
        });
      }
      // A real committed page, not SELECT/free-space estimates, proves recovery.
      this.#probeWrite = () =>
        transaction(db, () => {
          db.exec(
            "CREATE TABLE IF NOT EXISTS otk_storage_probe(id INTEGER PRIMARY KEY CHECK(id=1), value BLOB NOT NULL)",
          );
          db.exec(
            "INSERT OR REPLACE INTO otk_storage_probe VALUES(1, randomblob(4096))",
          );
        });
      logSettings(db, options.diagnostic);
      this.#storage = owner.register(path, this.#probeWrite);
    } catch (error) {
      this.#checkpointer?.terminate();
      try {
        db.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "SQLite startup and cleanup failed",
          { cause: error },
        );
      }
      throw error;
    }
  }
  get checkpointer(): WalCheckpointController | undefined {
    return this.#checkpointer;
  }
  transaction<T>(run: () => T): T {
    const failure = this.#storage.failure();
    if (failure) throw failure;
    const result = transaction(this.connection, run);
    this.#checkpointer?.notifyCommit();
    this.#reclaimer?.notifyCommit();
    return result;
  }
  /** An explicit replacement owner must prove a commit, not merely reopen. */
  probe(): void {
    this.#probeWrite();
    this.#storage.recovered();
  }
  /** Flush pending WAL checkpoints and shut down the background worker cleanly. */
  drainCheckpoints(): Promise<CheckpointDrainResult | undefined> {
    return this.#checkpointer?.drain() ?? Promise.resolve(undefined);
  }
  /** Drain background checkpoints before closing the SQLite writer connection. */
  async closeAsync(): Promise<void> {
    try {
      await this.drainCheckpoints();
    } finally {
      this.close();
    }
  }
  close(): void {
    this.#closed = true;
    this.#reclaimer?.close();
    this.#checkpointer?.terminate();
    try {
      this.connection.close();
    } finally {
      this.#storage.close();
    }
  }
}

let settingsLogged = false;
function logSettings(
  db: DatabaseSync,
  diagnostic?: (message: string) => void,
): void {
  if (settingsLogged || !diagnostic) return;
  diagnostic(`SQLite settings ${
    JSON.stringify({
      version: db.prepare("SELECT sqlite_version() AS version").get()!.version,
      mmap_size: db.prepare("PRAGMA mmap_size").get()!.mmap_size,
    })
  }`);
  settingsLogged = true;
}
