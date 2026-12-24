// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, Storage, StorageWrite } from "@otk/contract";

/** Set in an instance's own area once it holds every retained record. */
export const recordsImported = "host/legacy-records-imported";

/** Copy retained records once before the adapter starts using the shared area. */
export async function importInstanceRecords(
  previous: Storage,
  current: Storage,
  call: Call,
): Promise<void> {
  if ((await current.get({ key: recordsImported }, call)).value === true) {
    return;
  }
  let cursor: string | undefined;
  do {
    const page = await previous.scan({ cursor, limit: 64 }, call);
    const writes: StorageWrite[] = [];
    for (const { key, value } of page.items) {
      if ((await current.get({ key }, call)).value === undefined) {
        writes.push({ kind: "put", key, value });
      }
    }
    if (writes.length) await current.batch({ writes }, call);
    cursor = page.cursor;
  } while (cursor !== undefined);
  await current.put({ key: recordsImported, value: true }, call);
}
