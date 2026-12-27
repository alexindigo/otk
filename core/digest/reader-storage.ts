// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Call, Storage } from "@otk/contract";
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
import { providerAreaPath } from "./provider-area.ts";
import { sqliteRetry } from "./sqlite-lock.ts";

interface StorageWrites {
  committed?(): void;
  busy?: { busyms: number; retryms: number };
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

/** Open the shared adapter/reader record area, never the serving index. */
export function openReaderStorage(dataDir: string, writes?: StorageWrites): {
  storage: Storage;
  close(): Promise<void>;
} {
  const db = new OtkDb(dataDir, [pluginStorageMigrations], { busyms: 0 });
  const records = new PluginStore(db).scope("reader");

  function check(call: Call): void {
    call.signal.throwIfAborted();
  }

  function encode(value: unknown): string {
    const record = JSON.stringify(value);
    if (record === undefined) throw new TypeError("Reader record is not data");
    return record;
  }

  async function write(call: Call, effect: () => void): Promise<void> {
    check(call);
    if (writes?.busy) {
      await sqliteRetry(effect, call.signal, writes.busy, writes.wait ?? ready);
    } else effect();
  }

  function ready<T>(value: Promise<T>): Promise<T> {
    return value;
  }

  return {
    storage: {
      async get({ key }, call) {
        check(call);
        const value = records.get(key);
        return await Promise.resolve(
          value === undefined ? {} : {
            value: parseJson(value),
          },
        );
      },
      async put({ key, value }, call) {
        await write(call, () => records.set(key, encode(value)));
        writes?.committed?.();
        return {};
      },
      async delete({ key }, call) {
        await write(call, () => records.delete(key));
        return {};
      },
      async scan({ prefix = "", cursor, limit = 64 }, call) {
        check(call);
        if (!Number.isSafeInteger(limit) || limit < 1) {
          throw new TypeError("Invalid reader record limit");
        }
        const rows = records.scan({ prefix, after: cursor, limit: limit + 1 });
        const items = rows.slice(0, limit).map(function decode({ key, value }) {
          return { key, value: parseJson(value) };
        });
        return await Promise.resolve({
          items,
          ...(items.length < rows.length && { cursor: items.at(-1)!.key }),
        });
      },
      async batch({ writes: operations }, call) {
        await write(call, function batch() {
          records.transaction(function writeBatch() {
            for (const operation of operations) {
              if (operation.kind === "delete") records.delete(operation.key);
              else records.set(operation.key, encode(operation.value));
            }
          });
        });
        if (operations.some(({ kind }) => kind === "put")) {
          writes?.committed?.();
        }
        return {};
      },
    },
    close() {
      return db.close();
    },
  };
}
