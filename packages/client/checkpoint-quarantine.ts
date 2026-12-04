// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";

type StoragePort =
  & Pick<Storage, "getItem" | "setItem">
  & Partial<Pick<Storage, "removeItem">>;

export interface QuarantinedCheckpoint {
  readonly id: string;
  readonly filename: string;
  exportTo(download: (filename: string, raw: string) => void): void;
  discard(): void;
}

/** A single tab-local owner; neither its keys nor bytes enter active restore. */
export function checkpointQuarantine(
  scope: string,
  storage: StoragePort | null,
) {
  const prefix = `${scope}/quarantine/`;
  const records = new Map<string, string>();
  function retain(source: string, raw: string): void {
    if (!storage?.removeItem) throw new Error("Cannot move saved checkpoint");
    const id = `${prefix}${Date.now()}-${randomID()}`;
    storage.setItem(id, raw);
    if (storage.getItem(id) !== raw) {
      throw new Error("Quarantine did not retain saved checkpoint");
    }
    records.set(id, raw);
    // If storage refuses the copy, the original is never touched.
    storage.removeItem(source);
  }
  function load(keys: readonly string[]): void {
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      const raw = storage?.getItem(key);
      if (raw != null) records.set(key, raw);
    }
  }
  function current(): QuarantinedCheckpoint | undefined {
    const next = records.entries().next();
    if (next.done) return;
    const [id, raw] = next.value;
    const stamp = Number(id.slice(prefix.length).split("-", 1)[0]);
    const day = new Date(Number.isFinite(stamp) ? stamp : Date.now());
    const date = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
      .map((value) => String(value).padStart(2, "0")).join("-");
    return {
      id,
      filename: `otk-checkpoint-${date}.bin`,
      exportTo(download) {
        if (records.has(id)) download(this.filename, raw);
      },
      discard() {
        if (!records.has(id)) return;
        if (!storage?.removeItem) {
          throw new Error("Cannot discard saved checkpoint");
        }
        storage.removeItem(id);
        if (storage.getItem(id) !== null) {
          throw new Error("Checkpoint is still saved");
        }
        records.delete(id);
      },
    };
  }
  return { load, retain, current };
}
