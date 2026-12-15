// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, Storage } from "@otk/contract";
import { OtkDb, pluginStorageMigrations, PluginStore } from "@otk/store";
import { providerAreaPath } from "./provider-area.ts";

/** Instance state paths are exclusive; each reader uses its instance's area. */
export function openInstanceStorage(statePath: string, reader: string) {
  return openReaderStorage(providerAreaPath(statePath, reader));
}

/** Open the shared adapter/reader record area, never the serving index. */
export function openReaderStorage(dataDir: string): {
  storage: Storage;
  close(): void;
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

  return {
    storage: {
      async get({ key }, call) {
        check(call);
        const value = records.get(key);
        return await Promise.resolve(
          value === undefined ? {} : {
            value: JSON.parse(value),
          },
        );
      },
      async put({ key, value }, call) {
        check(call);
        records.set(key, encode(value));
        return await Promise.resolve({});
      },
      async delete({ key }, call) {
        check(call);
        records.delete(key);
        return await Promise.resolve({});
      },
      async scan({ prefix = "", cursor, limit = 64 }, call) {
        check(call);
        if (!Number.isSafeInteger(limit) || limit < 1) {
          throw new TypeError("Invalid reader record limit");
        }
        const rows = records.scan({ prefix, after: cursor, limit: limit + 1 });
        const items = rows.slice(0, limit).map(function decode({ key, value }) {
          return { key, value: JSON.parse(value) };
        });
        return await Promise.resolve({
          items,
          ...(items.length < rows.length && { cursor: items.at(-1)!.key }),
        });
      },
      async batch({ writes }, call) {
        check(call);
        records.transaction(function writeBatch() {
          for (const write of writes) {
            if (write.kind === "delete") records.delete(write.key);
            else records.set(write.key, encode(write.value));
          }
        });
        return await Promise.resolve({});
      },
    },
    close() {
      db.close();
    },
  };
}
