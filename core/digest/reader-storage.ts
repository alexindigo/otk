// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Call, Storage } from "@otk/contract";
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
import { providerAreaPath } from "./provider-area.ts";
import { sqliteRetry } from "./sqlite-lock.ts";

export const DEFAULT_READER_STORAGE_BUSY = Object.freeze({
  busyms: 5000,
  retryms: 50,
});

export interface StorageWrites {
  committed?(keys: readonly string[]): void;
  busy?: { busyms: number; retryms: number } | false;
  wait?<T>(value: Promise<T>): Promise<T>;
}

/** Instance state paths are exclusive; each reader uses its instance's area. */
export function openInstanceStorage(
  statePath: string,
  reader: string,
  writes?: StorageWrites,
) {
  return openReaderStorage(providerAreaPath(statePath, reader), writes);
}

/** Wrap a scoped PluginStore with abort checking, SQLITE_BUSY retries, and put-key commit notifications. */
export function createReaderStorage(
  records: ReturnType<PluginStore["scope"]>,
  writes?: StorageWrites,
): Storage {
  function check(call: Call): void {
    call.signal.throwIfAborted();
  }

  function encode(value: unknown): string {
    const record = JSON.stringify(value);
    if (record === undefined) throw new TypeError("Reader record is not data");
    return record;
  }

  function ready<T>(value: Promise<T>): Promise<T> {
    return value;
  }

  async function run<T>(call: Call, effect: () => T): Promise<T> {
    check(call);
    if (writes?.busy) {
      return await sqliteRetry(
        effect,
        call.signal,
        writes.busy,
        writes.wait ?? ready,
      );
    }
    return effect();
  }

  return {
    async get({ key }, call) {
      const value = await run(call, () => records.get(key));
      return value === undefined ? {} : { value: parseJson(value) };
    },
    async put({ key, value }, call) {
      await run(call, () => records.set(key, encode(value)));
      writes?.committed?.([key]);
      return {};
    },
    async delete({ key }, call) {
      await run(call, () => records.delete(key));
      return {};
    },
    async scan({ prefix = "", cursor, limit = 64 }, call) {
      check(call);
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new TypeError("Invalid reader record limit");
      }
      const rows = await run(
        call,
        () => records.scan({ prefix, after: cursor, limit: limit + 1 }),
      );
      const items = rows.slice(0, limit).map(function decode({ key, value }) {
        return { key, value: parseJson(value) };
      });
      return {
        items,
        ...(items.length < rows.length && { cursor: items.at(-1)!.key }),
      };
    },
    async batch({ writes: operations }, call) {
      await run(call, function batch() {
        records.transaction(function writeBatch() {
          for (const operation of operations) {
            if (operation.kind === "delete") records.delete(operation.key);
            else records.set(operation.key, encode(operation.value));
          }
        });
      });
      const putKeys = operations
        .filter((operation) => operation.kind === "put")
        .map((operation) => operation.key);
      if (putKeys.length) {
        writes?.committed?.(putKeys);
      }
      return {};
    },
  };
}

/** Open the shared adapter/reader record area, never the serving index. */
export function openReaderStorage(dataDir: string, writes?: StorageWrites): {
  storage: Storage;
  close(): Promise<void>;
} {
  const db = new OtkDb(dataDir, [pluginStorageMigrations], { busyms: 0 });
  const records = new PluginStore(db).scope("reader");
  return {
    storage: createReaderStorage(records, {
      ...writes,
      busy: writes?.busy === false
        ? undefined
        : writes?.busy ?? DEFAULT_READER_STORAGE_BUSY,
    }),
    close() {
      return db.close();
    },
  };
}
