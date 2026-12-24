// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, Storage, StorageWrite } from "@otk/contract";

/** Both retained record families already encode their own strings. */
export class Records {
  readonly #pending = new Map<string, string>();
  readonly #call: Call = { signal: new AbortController().signal };
  #tail = Promise.resolve();

  constructor(readonly storage: () => Storage | undefined = () => undefined) {}

  /** Keep read/modify/batch and bounded retire sweeps ordered like the old
   * synchronous record owner, without spanning a database transaction. */
  ordered<T>(run: () => Promise<T>): Promise<T> {
    const work = this.#tail.then(run);
    this.#tail = work.then(() => {}, () => {});
    return work;
  }

  async get(key: string): Promise<string | undefined> {
    const storage = this.storage();
    const value = storage
      ? (await storage.get({ key }, this.#call)).value
      : this.#pending.get(key);
    return value === undefined ? undefined : recordText(value);
  }

  async scan(prefix: string, limit: number, after?: string) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("Expected positive record page size");
    }
    const storage = this.storage();
    if (storage) {
      const { items } = await storage.scan(
        { prefix, cursor: after, limit },
        this.#call,
      );
      return items.map(({ key, value }) => ({ key, value: recordText(value) }));
    }
    return [...this.#pending].filter(([key]) =>
      key.startsWith(prefix) && (after === undefined || key > after)
    ).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, limit)
      .map(([key, value]) => ({ key, value }));
  }

  /** Keys only, so one unusable value cannot hide the rows around it. */
  async keys(prefix: string, limit: number, after?: string): Promise<string[]> {
    const storage = this.storage();
    if (!storage) {
      return (await this.scan(prefix, limit, after)).map(({ key }) => key);
    }
    const { items } = await storage.scan(
      { prefix, cursor: after, limit },
      this.#call,
    );
    return items.map(({ key }) => key);
  }

  /** Rows written before the storage was available. */
  get staged(): boolean {
    return this.#pending.size > 0;
  }

  async batch(writes: readonly StorageWrite[]): Promise<void> {
    if (!writes.length) return;
    const storage = this.storage();
    if (storage) {
      await storage.batch({ writes }, this.#call);
    } else {
      for (const write of writes) {
        if (write.kind === "put") {
          this.#pending.set(write.key, recordText(write.value));
        } else this.#pending.delete(write.key);
      }
    }
  }

  /** Explicit writes win over a staged value of the same key. */
  async persistStaged(writes: readonly StorageWrite[]): Promise<void> {
    await this.batch([
      ...Array.from(this.#pending, ([key, value]) => putRecord(key, value)),
      ...writes,
    ]);
    this.#pending.clear();
  }

  close(): Promise<void> {
    // Join queued writes before the serving SQLite owner can close. The scoped
    // port itself belongs to the instance and survives placement restarts.
    return this.ordered(() => {
      this.#pending.clear();
      return Promise.resolve();
    });
  }
}

function recordText(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Invalid V2 record");
  return value;
}

export function putRecord(key: string, value: string): StorageWrite {
  return { kind: "put", key, value };
}
