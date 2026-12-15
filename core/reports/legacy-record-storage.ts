// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, Storage } from "@otk/contract";
import type { PluginStorage } from "@otk/harness";

/** Expose an existing string-record namespace without changing its bytes. */
export function legacyRecordStorage(records: PluginStorage): Storage {
  function text(value: unknown): string {
    if (typeof value !== "string") throw new TypeError("Expected record text");
    return value;
  }

  // The serving store is synchronous; return the result without adding another
  // SQLite owner or keeping a transaction open across await.
  function access<T>(call: Call, run: () => T): Promise<T> {
    try {
      call.signal.throwIfAborted();
      return Promise.resolve(run());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  return {
    get: ({ key }, call) =>
      access(call, () => {
        const value = records.get(key);
        return value === undefined ? {} : { value };
      }),
    put: ({ key, value }, call) =>
      access(call, () => {
        records.set(key, text(value));
        return {};
      }),
    delete: ({ key }, call) =>
      access(call, () => {
        records.delete(key);
        return {};
      }),
    scan: ({ prefix = "", cursor, limit = 64 }, call) =>
      access(call, () => {
        const items = records.scan({ prefix, after: cursor, limit });
        // A filled page may be continued; end on the first short/empty page.
        return {
          items,
          ...(items.length === limit && { cursor: items.at(-1)!.key }),
        };
      }),
    batch: ({ writes }, call) =>
      access(call, () => {
        records.transaction(function writeBatch() {
          for (const write of writes) {
            if (write.kind === "put") records.set(write.key, text(write.value));
            else records.delete(write.key);
          }
        });
        return {};
      }),
  };
}
