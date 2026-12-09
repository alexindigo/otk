// SPDX-License-Identifier: LGPL-3.0-only
import { OtkDb, type StoreWrite } from "../db.ts";
import type { StoreQueries } from "../wal-reader.ts";
import { connectionReadQueries } from "./read-projections.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const pluginStorageMigrations: FeatureMigrations = {
  feature: "plugin-storage",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/plugin-storage/001.sql", import.meta.url),
  }],
};

/** An ordered, detached write plan for one namespace. Reads that determine
 * mutations belong in a named worker-local command, not in the plan. */
export type PluginStorageMutation =
  | { readonly kind: "put"; readonly key: string; readonly value: string }
  | { readonly kind: "remove"; readonly key: string };

function requirePluginNamespace(namespace: string): string {
  if (typeof namespace !== "string" || !namespace) {
    throw new TypeError("Plugin namespace must not be empty");
  }
  return namespace;
}

/** Only an existing instance supplies its frozen legacy namespace. */
export function pluginStorageNamespace(
  instance: { id: string; pluginNamespace?: string },
): string {
  return requirePluginNamespace(
    instance.pluginNamespace ?? `instance:${instance.id}`,
  );
}

function applyPluginMutation(
  db: OtkDb,
  namespace: string,
  operation: PluginStorageMutation,
): void {
  switch (operation.kind) {
    case "put":
      db.connection.prepare(
        "INSERT INTO plugin_storage(namespace,key,value) VALUES(?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",
      ).run(namespace, operation.key, operation.value);
      return;
    case "remove":
      db.connection.prepare(
        "DELETE FROM plugin_storage WHERE namespace=? AND key=?",
      ).run(namespace, operation.key);
      return;
    default:
      throw new TypeError("Unknown plugin storage mutation");
  }
}

/** SQLite BINARY orders valid text by UTF-8, not JavaScript's UTF-16 order. */
function compareKeys(left: string, right: string): number {
  const encoder = new TextEncoder(),
    a = encoder.encode(left),
    b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}
function prefixUpper(prefix: string): string | undefined {
  const chars = [...prefix];
  for (let i = chars.length - 1; i >= 0; i--) {
    const point = chars[i].codePointAt(0)!;
    if (point < 0x10ffff) {
      const next = point === 0xd7ff ? 0xe000 : point + 1;
      return chars.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
}
/** No harness dependency or record schema: every plugin owns its keys and values. */
export class PluginStore {
  readonly #writer?: OtkDb;
  readonly #queries: StoreQueries;
  constructor(source: OtkDb | StoreQueries) {
    if (source instanceof OtkDb) {
      this.#writer = source;
      this.#queries = connectionReadQueries(source.connection);
    } else this.#queries = source;
  }

  get db(): OtkDb {
    if (!this.#writer) {
      throw new Error("Use a named worker command for plugin storage writes");
    }
    return this.#writer;
  }

  put(namespace: string, key: string, value: string, tx?: StoreWrite): void {
    this.batch(namespace, [{ kind: "put", key, value }], tx);
  }

  remove(namespace: string, key: string, tx?: StoreWrite): void {
    this.batch(namespace, [{ kind: "remove", key }], tx);
  }

  batch(
    namespace: string,
    operations: readonly PluginStorageMutation[],
    tx?: StoreWrite,
  ): void {
    requirePluginNamespace(namespace);
    const db = this.db;
    db.write(function applyPluginBatch() {
      for (const operation of operations) {
        applyPluginMutation(db, namespace, operation);
      }
    }, tx);
  }

  scopeInstance(
    instance: { id: string; pluginNamespace?: string },
  ): ReturnType<PluginStore["scope"]> {
    return this.scope(pluginStorageNamespace(instance));
  }

  /** A worker-local command can reuse the synchronous scope in its own write. */
  scope(namespace: string, tx?: StoreWrite): {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
    delete(key: string): void;
    scan(
      input: { prefix: string; after?: string; limit: number },
    ): { key: string; value: string }[];
    transaction<T>(run: () => T): T;
  } {
    requirePluginNamespace(namespace);
    let transaction = tx;
    return {
      get: (key: string): string | undefined => {
        const row = this.#queries.get(
          "SELECT value FROM plugin_storage WHERE namespace=? AND key=?",
          namespace,
          key,
        );
        return row ? String(row.value) : undefined;
      },
      set: (key: string, value: string): void => {
        this.put(namespace, key, value, transaction);
      },
      delete: (key: string): void => {
        this.remove(namespace, key, transaction);
      },
      scan: (
        input: { prefix: string; after?: string; limit: number },
      ): { key: string; value: string }[] => {
        if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
          throw new TypeError("Expected positive plugin scan limit");
        }
        const exclusive = input.after !== undefined &&
          compareKeys(input.after, input.prefix) >= 0;
        const lower = exclusive ? input.after! : input.prefix;
        const upper = prefixUpper(input.prefix);
        const parameters: (string | number)[] = [namespace, lower];
        if (upper !== undefined) parameters.push(upper);
        parameters.push(input.limit);
        return this.#queries.all(
          `SELECT key,value FROM plugin_storage WHERE namespace=? AND key${
            exclusive ? ">" : ">="
          }?${upper !== undefined ? " AND key<?" : ""} ORDER BY key LIMIT ?`,
          ...parameters,
        ).map((row) => ({
          key: String(row.key),
          value: String(row.value),
        }));
      },
      transaction: <T>(run: () => T): T =>
        this.db.write((scope) => {
          const before = transaction;
          transaction = scope;
          try {
            return run();
          } finally {
            transaction = before;
          }
        }, transaction),
    };
  }
}
