// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb, StoreWrite } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";
import { parseJson } from "@otk/json";

export type PluginDataScope =
  | { kind: "global" }
  | { kind: "project"; projectKey: string }
  | { kind: "task"; taskID: string };
export interface PluginDataRecord {
  value: unknown;
  revision: number;
}
export type PluginDataBatchOp =
  | { op: "set"; key: string; value: unknown; expectedRevision?: number }
  | { op: "delete"; key: string; expectedRevision?: number };
export type PluginDataBatchResult =
  | { ok: false; code: "conflict"; key: string }
  | {
    ok: true;
    results: (
      | { key: string; op: "set"; revision: number }
      | { key: string; op: "delete"; deleted: boolean }
    )[];
  };
function dataText(
  value: unknown,
  max: number,
  empty = false,
): asserts value is string {
  if (
    typeof value !== "string" || (!empty && !value.length) ||
    value.length > max || value.includes("\0") || !value.isWellFormed()
  ) throw new TypeError("Invalid plugin data key");
}
function dataPrefix(scope: PluginDataScope): string {
  if (scope?.kind === "global" && Object.keys(scope).length === 1) {
    return "data:global:";
  }
  if (scope?.kind === "project" && Object.keys(scope).length === 2) {
    dataText(scope.projectKey, 512);
    return `data:project:${encodeURIComponent(scope.projectKey)}:`;
  }
  if (scope?.kind === "task" && Object.keys(scope).length === 2) {
    dataText(scope.taskID, 512);
    return `data:task:${encodeURIComponent(scope.taskID)}:`;
  }
  throw new TypeError("Invalid plugin data scope");
}
function dataKey(scope: PluginDataScope, key: string): string {
  dataText(key, 200);
  return dataPrefix(scope) + key;
}
function dataRevision(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError("Invalid plugin data revision");
  }
}
function dataValue(valueJson: string): unknown {
  if (
    typeof valueJson !== "string" ||
    new TextEncoder().encode(valueJson).length > 64 * 1024
  ) {
    throw new TypeError("Plugin data value must be JSON within 64 KiB");
  }
  return parseJson(valueJson);
}
function dataRecord(raw: string | undefined): PluginDataRecord | null {
  if (raw === undefined) return null;
  const record = parseJson<PluginDataRecord>(raw);
  if (
    !record || !Object.hasOwn(record, "value") ||
    !Number.isSafeInteger(record.revision) || record.revision < 1
  ) {
    throw new TypeError("Malformed plugin data record");
  }
  return record;
}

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
  getDataInTx(
    namespace: string,
    scope: PluginDataScope,
    key: string,
    tx: StoreWrite,
  ): PluginDataRecord | null {
    return dataRecord(this.getInTx(namespace, dataKey(scope, key), tx));
  }
  setDataInTx(
    namespace: string,
    scope: PluginDataScope,
    key: string,
    valueJson: string,
    expectedRev: number | undefined,
    tx: StoreWrite,
  ): { ok: true; revision: number } | { ok: false; code: "conflict" } {
    return this.db.write(() => {
      dataRevision(expectedRev);
      const value = dataValue(valueJson);
      const revision = this.getDataInTx(namespace, scope, key, tx)?.revision ??
        0;
      if (expectedRev !== undefined && expectedRev !== revision) {
        return { ok: false, code: "conflict" };
      }
      if (!Number.isSafeInteger(revision + 1)) {
        throw new TypeError("Plugin data revision exhausted");
      }
      this.setInTx(
        namespace,
        dataKey(scope, key),
        JSON.stringify({ value, revision: revision + 1 }),
        tx,
      );
      return { ok: true, revision: revision + 1 };
    }, tx);
  }
  deleteDataInTx(
    namespace: string,
    scope: PluginDataScope,
    key: string,
    expectedRev: number | undefined,
    tx: StoreWrite,
  ): { ok: true; deleted: boolean } | { ok: false; code: "conflict" } {
    return this.db.write(() => {
      dataRevision(expectedRev);
      const record = this.getDataInTx(namespace, scope, key, tx);
      if (
        expectedRev !== undefined && expectedRev !== (record?.revision ?? 0)
      ) return { ok: false, code: "conflict" };
      if (record) this.deleteInTx(namespace, dataKey(scope, key), tx);
      return { ok: true, deleted: record !== null };
    }, tx);
  }
  listDataInTx(
    namespace: string,
    scope: PluginDataScope,
    prefix = "",
    limit = 100,
    tx: StoreWrite,
  ): Array<PluginDataRecord & { key: string }> {
    return this.db.write(() => {
      dataText(prefix, 200, true);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
        throw new TypeError("Invalid plugin data list limit");
      }
      const base = dataPrefix(scope);
      return this.scope(namespace).scan({ prefix: base + prefix, limit }).map((
        row,
      ) => ({
        key: row.key.slice(base.length),
        ...dataRecord(row.value)!,
      }));
    }, tx);
  }
  batchDataInTx(
    namespace: string,
    scope: PluginDataScope,
    ops: PluginDataBatchOp[],
    tx: StoreWrite,
  ): PluginDataBatchResult {
    return this.db.write(() => {
      dataPrefix(scope);
      if (!Array.isArray(ops) || ops.length < 1 || ops.length > 64) {
        throw new TypeError("Plugin data batch requires 1..64 operations");
      }
      const keys = new Set<string>();
      const prepared = ops.map((op) => {
        if (!op || (op.op !== "set" && op.op !== "delete")) {
          throw new TypeError("Invalid plugin data batch operation");
        }
        dataKey(scope, op.key);
        if (keys.has(op.key)) {
          throw new TypeError("Duplicate key in plugin data batch");
        }
        keys.add(op.key);
        dataRevision(op.expectedRevision);
        const valueJson = op.op === "set"
          ? JSON.stringify(op.value)
          : undefined;
        if (op.op === "set") dataValue(valueJson!);
        const record = this.getDataInTx(namespace, scope, op.key, tx);
        if (
          op.op === "set" && !Number.isSafeInteger((record?.revision ?? 0) + 1)
        ) throw new TypeError("Plugin data revision exhausted");
        return { op, valueJson, record };
      });
      for (const { op, record } of prepared) {
        if (
          op.expectedRevision !== undefined &&
          op.expectedRevision !== (record?.revision ?? 0)
        ) {
          return { ok: false, code: "conflict", key: op.key };
        }
      }
      const results: Extract<PluginDataBatchResult, { ok: true }>["results"] =
        [];
      for (const { op, valueJson, record } of prepared) {
        if (op.op === "set") {
          const revision = (record?.revision ?? 0) + 1;
          this.setInTx(
            namespace,
            dataKey(scope, op.key),
            JSON.stringify({ value: dataValue(valueJson!), revision }),
            tx,
          );
          results.push({ key: op.key, op: "set", revision });
        } else {
          if (record) this.deleteInTx(namespace, dataKey(scope, op.key), tx);
          results.push({ key: op.key, op: "delete", deleted: record !== null });
        }
      }
      return { ok: true, results };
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
