// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { parseJson } from "@otk/json";

export const pluginStorageMigrations: FeatureMigrations = {
  feature: "plugin-storage",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/plugin-storage/001.sql", import.meta.url),
  }],
};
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
  constructor(readonly db: OtkDb) {}
  /** Only an existing instance supplies its frozen legacy namespace. */
  scopeInstance(
    instance: { id: string; pluginNamespace?: string },
  ): ReturnType<PluginStore["scope"]> {
    const namespace = instance.pluginNamespace ?? `instance:${instance.id}`;
    if (namespace.startsWith("otk-plugin:")) {
      throw new TypeError("Reserved OTK plugin namespace");
    }
    return this.scope(namespace);
  }
  getInTx(namespace: string, key: string, tx: StoreWrite): string | undefined {
    return this.db.write(() => this.scope(namespace).get(key), tx);
  }
  setInTx(namespace: string, key: string, value: string, tx: StoreWrite): void {
    this.db.write(() => {
      this.db.connection.prepare(
        "INSERT INTO plugin_storage(namespace,key,value) VALUES(?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",
      ).run(namespace, key, value);
    }, tx);
  }
  deleteInTx(namespace: string, key: string, tx: StoreWrite): void {
    this.db.write(() => {
      this.db.connection.prepare(
        "DELETE FROM plugin_storage WHERE namespace=? AND key=?",
      ).run(namespace, key);
    }, tx);
  }
  deletePrefixInTx(namespace: string, prefix: string, tx: StoreWrite): void {
    this.db.write(() => {
      const upper = prefixUpper(prefix);
      this.db.connection.prepare(
        `DELETE FROM plugin_storage WHERE namespace=? AND key>=?${
          upper === undefined ? "" : " AND key<?"
        }`,
      ).run(
        ...(upper === undefined
          ? [namespace, prefix]
          : [namespace, prefix, upper]),
      );
    }, tx);
  }
  /** Native deletion cleans every OTK plugin, including disabled/uninstalled ones. */
  deleteSessionInTx(sessionID: string, tx: StoreWrite): void {
    this.db.write(() => {
      const prefix = `session:${sessionID}:`;
      this.db.connection.prepare(
        "DELETE FROM plugin_storage WHERE namespace>=? AND namespace<? AND key>=? AND key<?",
      ).run("otk-plugin:", "otk-plugin;", prefix, prefixUpper(prefix)!);
    }, tx);
  }
  /** One envelope per session. Revision zero means the record does not exist. */
  setSessionRecordInTx(
    namespace: string,
    sessionID: string,
    valueJson: string,
    expectedRev: number | undefined,
    tx: StoreWrite,
  ): { ok: true; revision: number } | { ok: false; code: "conflict" } {
    return this.db.write(() => {
      if (new TextEncoder().encode(valueJson).length > 16 * 1024) {
        throw new TypeError("Plugin session value exceeds 16 KiB");
      }
      const value = parseJson(valueJson);
      const key = `session:${sessionID}:record`;
      const raw = this.getInTx(namespace, key, tx);
      const revision = raw === undefined
        ? 0
        : parseJson<{ revision: number }>(raw).revision;
      if (!Number.isSafeInteger(revision) || revision < 0) {
        throw new TypeError("Malformed plugin session revision");
      }
      if (expectedRev !== undefined && expectedRev !== revision) {
        return { ok: false, code: "conflict" };
      }
      this.setInTx(
        namespace,
        key,
        JSON.stringify({ value, revision: revision + 1 }),
        tx,
      );
      return { ok: true, revision: revision + 1 };
    }, tx);
  }
  scope(namespace: string): {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
    delete(key: string): void;
    scan(
      input: { prefix: string; after?: string; limit: number },
    ): { key: string; value: string }[];
    transaction<T>(run: () => T): T;
  } {
    if (!namespace) throw new TypeError("Plugin namespace must not be empty");
    let transaction: StoreWrite | undefined;
    const write = <T>(run: () => T) => this.db.write(run, transaction);
    return {
      get: (key: string): string | undefined => {
        const row = this.db.connection.prepare(
          "SELECT value FROM plugin_storage WHERE namespace=? AND key=?",
        ).get(namespace, key);
        return row ? String(row.value) : undefined;
      },
      set: (key: string, value: string): void => {
        write(() =>
          this.db.connection.prepare(
            "INSERT INTO plugin_storage(namespace,key,value) VALUES(?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value",
          ).run(namespace, key, value)
        );
      },
      delete: (key: string): void => {
        write(() =>
          this.db.connection.prepare(
            "DELETE FROM plugin_storage WHERE namespace=? AND key=?",
          ).run(namespace, key)
        );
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
        return this.db.connection.prepare(
          `SELECT key,value FROM plugin_storage WHERE namespace=? AND key${
            exclusive ? ">" : ">="
          }?${upper !== undefined ? " AND key<?" : ""} ORDER BY key LIMIT ?`,
        ).all(...parameters).map((row) => ({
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
