// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Call, Storage } from "@otk/contract";
import { type NativeContextRecord, retainedMessage } from "./records.ts";

type ContextMessage = NativeContextRecord;
interface SavedRecord {
  version: 1;
  id: string;
  sessionID: string;
  created: number;
  request?: Record<string, unknown>;
  nativeRequest?: boolean;
  message?: ContextMessage;
}
const reverseID = (id: string): string =>
  id.split("").map((char) =>
    (65535 - char.charCodeAt(0)).toString(16).padStart(4, "0")
  ).join("") + "ffff";
/** V1 owns its schema and migration. Host storage contains only opaque values. */
export class V1RecordRetention {
  #memory = new Map<string, string>();
  readonly #call: Call = { signal: new AbortController().signal };
  #queue = Promise.resolve();

  constructor(
    readonly contractStorage: () => Storage | undefined = noStorage,
  ) {}

  #ordered<T>(run: () => Promise<T>): Promise<T> {
    const work = this.#queue.then(run);
    this.#queue = work.then(function settled() {}, function failed() {});
    return work;
  }

  open(): Promise<void> {
    return this.#ordered(async () => {
      const storage = this.contractStorage();
      if (!storage) return;
      const { value } = await storage.get(
        { key: "records/schema" },
        this.#call,
      );
      if (value !== undefined && value !== "1") {
        throw new Error("Unsupported V1 retained record schema");
      }
      await storage.batch({
        writes: [
          putRecord("records/schema", "1"),
          ...Array.from(this.#memory, ([key, value]) => putRecord(key, value)),
        ],
      }, this.#call);
      this.#memory.clear();
    });
  }

  drain(): Promise<void> {
    return this.#queue;
  }

  #prefix(session: string): string {
    return `records/identity/${encodeURIComponent(session)}/`;
  }
  #timeline(session: string): string {
    return `records/timeline/${encodeURIComponent(session)}/`;
  }
  #key(row: SavedRecord): string {
    return this.#prefix(row.sessionID) + encodeURIComponent(row.id);
  }
  #order(row: SavedRecord): string {
    return this.#timeline(row.sessionID) +
      String(Number.MAX_SAFE_INTEGER - row.created).padStart(16, "0") + "/" +
      reverseID(row.id);
  }
  #record(
    sessionID: string,
    id: string,
    value: unknown,
  ): SavedRecord | undefined {
    if (!value) return;
    if (typeof value !== "string") {
      throw new Error("Invalid V1 retained record");
    }
    const row: SavedRecord = parseJson(value);
    if (row.version !== 1 || row.sessionID !== sessionID || row.id !== id) {
      throw new Error("Invalid V1 retained record");
    }
    if (row.message) row.message = retainedMessage(row.message);
    return row;
  }
  async read(sessionID: string, id: string): Promise<SavedRecord | undefined> {
    const key = this.#prefix(sessionID) + encodeURIComponent(id);
    const storage = this.contractStorage();
    const value = storage
      ? (await storage.get({ key }, this.#call)).value
      : this.#memory.get(key);
    return this.#record(sessionID, id, value);
  }
  retainObservation(
    sessionID: string,
    id: string,
    request: Record<string, unknown>,
    created: number,
    nativeRequest = false,
  ): Promise<void> {
    return this.#ordered(async () => {
      const previous = await this.read(sessionID, id);
      if (previous?.message || previous?.nativeRequest && !nativeRequest) {
        return;
      }
      await this.#write({
        sessionID,
        id,
        request,
        created: previous?.created ?? created,
        nativeRequest,
      });
    });
  }
  retain(row: Omit<SavedRecord, "version">): Promise<void> {
    return this.#ordered(() => this.#write(row));
  }
  async #write(row: Omit<SavedRecord, "version">): Promise<void> {
    const storage = this.contractStorage();
    const saved: SavedRecord = { ...row, version: 1 };
    const writes = [
      putRecord(this.#key(saved), JSON.stringify(saved)),
      ...(saved.message
        ? [putRecord(this.#order(saved), JSON.stringify(saved.message))]
        : []),
    ];
    if (storage) await storage.batch({ writes }, this.#call);
    else for (const { key, value } of writes) this.#memory.set(key, value);
  }
  async readPage(
    sessionID: string,
    before: { created: number; id: string } | undefined,
    limit: number,
  ): Promise<ContextMessage[]> {
    const storage = this.contractStorage();
    const prefix = this.#timeline(sessionID);
    // Chronological key is newest first, independently of provider message IDs.
    const cursor = before && this.#order({ ...before, sessionID, version: 1 });
    const items = storage
      ? (await storage.scan({ prefix, cursor, limit }, this.#call)).items
      : [...this.#memory].filter(([key]) =>
        key.startsWith(prefix) && (!cursor || key > cursor)
      ).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit).map(
        ([key, value]) => ({ key, value }),
      );
    return items.map(function message({ value }) {
      if (typeof value !== "string") {
        throw new Error("Invalid V1 retained record body");
      }
      return retainedMessage(parseJson(value));
    });
  }
  retire(sessionID: string): Promise<void> {
    return this.#ordered(async () => {
      const storage = this.contractStorage();
      for (
        const prefix of [this.#prefix(sessionID), this.#timeline(sessionID)]
      ) {
        if (!storage) {
          for (const key of this.#memory.keys()) {
            if (key.startsWith(prefix)) this.#memory.delete(key);
          }
          continue;
        }
        for (;;) {
          const { items } = await storage.scan(
            { prefix, limit: 100 },
            this.#call,
          );
          if (!items.length) break;
          await storage.batch({
            writes: items.map(function remove({ key }) {
              return { kind: "delete" as const, key };
            }),
          }, this.#call);
        }
      }
    });
  }
}

function noStorage(): undefined {
  return undefined;
}

function putRecord(key: string, value: string) {
  return { kind: "put" as const, key, value };
}
