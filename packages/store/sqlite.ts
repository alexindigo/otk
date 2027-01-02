// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { join, resolve } from "@std/path";
import { transaction } from "./transaction.ts";
import {
  type CheckpointConfig,
  type CheckpointDrainResult,
  type CheckpointLease,
  type CheckpointWorkerError,
  DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  sharedCheckpoints,
  shouldSpawnCheckpointWorker,
  type WalCheckpointController,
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

export interface SqliteOptions {
  /** Zero is fail-fast: an external cooperative owner waits/retries lock readiness. */
  busyms: number;
  observerError?: (error: unknown) => void;
  /** The application owns diagnostic level and transport; stdout is a protocol. */
  diagnostic?: (message: string) => void;
  availability?: StorageAvailability;
  /** Off-thread WAL checkpoint worker with a writer autocheckpoint backstop. */
  backgroundCheckpoint?: boolean;
  /** Optional threshold overrides for the background WAL checkpoint worker. */
  checkpoint?: Partial<CheckpointConfig>;
}

export const FALLBACK_WAL_AUTOCHECKPOINT = 1000;
export const WRITER_AUTOCHECKPOINT_BACKSTOP = 20_000;

export type SqliteFileSizes =
  | { state: "available"; databaseBytes: number; walBytes: number }
  | { state: "unavailable" };
export type SqliteStorageStats =
  | {
    state: "available";
    databaseBytes: number;
    walBytes: number;
    reusableBytes: number;
  }
  | { state: "unavailable" };

/** Filesystem-only accounting never opens a second connection or exposes paths. */
export function measureSqliteFileSizes(dbPath: string): SqliteFileSizes {
  try {
    const database = Deno.statSync(dbPath);
    if (!database.isFile) return { state: "unavailable" };
    let walBytes = 0;
    try {
      const wal = Deno.statSync(`${dbPath}-wal`);
      if (!wal.isFile) return { state: "unavailable" };
      walBytes = wal.size;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return { state: "available", databaseBytes: database.size, walBytes };
  } catch {
    return { state: "unavailable" };
  }
}

/** Read-only owner-local pragmas: measurement never checkpoints or compacts. */
export function measureSqliteFiles(
  db: DatabaseSync,
  dbPath: string,
): SqliteStorageStats {
  try {
    const sizes = measureSqliteFileSizes(dbPath);
    if (sizes.state !== "available") return sizes;
    const pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
    const free = Number(
      db.prepare("PRAGMA freelist_count").get()!.freelist_count,
    );
    const size = Number(db.prepare("PRAGMA page_size").get()!.page_size);
    if (
      ![pages, free, size].every(Number.isSafeInteger) ||
      pages < 0 || free < 0 || free > pages || size <= 0
    ) {
      return { state: "unavailable" };
    }
    return { ...sizes, reusableBytes: free * size };
  } catch {
    return { state: "unavailable" };
  }
}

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
  readonly #checkpointLease?: CheckpointLease;
  readonly #path: string;
  #closed = false;
  #closing?: Promise<void>;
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
    this.#path = path;
    this.availability = options.availability ?? processStorage;
    const owner = this.availability;
    const guard = <T>(operation: string, run: () => T): T => {
      if (this.#closed && operation !== "close") {
        throw new Error("SQLite database is closed");
      }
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
    let storage: StorageConnection | undefined;
    try {
      guard("permissions", () => Deno.chmodSync(path, 0o600));
      // Install the lock wait before WAL selection (concurrent first open).
      db.exec(
        `PRAGMA busy_timeout=${options.busyms}; PRAGMA journal_mode=WAL; PRAGMA mmap_size=0; PRAGMA foreign_keys=ON`,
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
        db.exec(`PRAGMA wal_autocheckpoint=${WRITER_AUTOCHECKPOINT_BACKSTOP}`);
        this.#checkpointLease = sharedCheckpoints.acquire(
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
        this.#checkpointer = this.#checkpointLease.controller;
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
      this.#storage = storage = owner.register(path, this.#probeWrite);
    } catch (error) {
      // Checkpoint workers are lazy: no work is admitted during construction.
      try {
        db.close();
      } catch {
        // Preserve the original construction failure.
      } finally {
        void this.#checkpointLease?.release().catch(() => {});
        storage?.close();
      }
      throw error;
    }
  }
  get checkpointer(): WalCheckpointController | undefined {
    return this.#checkpointer;
  }
  measure(): SqliteStorageStats {
    return this.#closed
      ? { state: "unavailable" }
      : measureSqliteFiles(this.connection, this.#path);
  }
  transaction<T>(run: () => T): T {
    const failure = this.#storage.failure();
    if (failure) throw failure;
    const result = transaction(this.connection, run);
    this.#checkpointer?.notifyCommit();
    return result;
  }
  /** An explicit replacement owner must prove a commit, not merely reopen. */
  probe(): void {
    this.#probeWrite();
    this.#storage.recovered();
  }
  /** Flush pending WAL checkpoints and shut down the background worker cleanly. */
  drainCheckpoints(): Promise<CheckpointDrainResult | undefined> {
    return this.#checkpointLease?.release() ?? Promise.resolve(undefined);
  }
  /** Refuse new work immediately and join release of every owned connection. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    return this.#closing = this.#close();
  }
  async #close(): Promise<void> {
    try {
      await this.drainCheckpoints();
    } finally {
      try {
        this.connection.close();
      } finally {
        this.#storage.close();
      }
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
