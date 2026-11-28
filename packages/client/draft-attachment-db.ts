// SPDX-License-Identifier: LGPL-3.0-only

export interface DraftAttachmentDB {
  put(draft: string, attachment: string, bytes: string): Promise<void>;
  get(draft: string, attachment: string): Promise<string | undefined>;
  remove(draft: string, attachment: string): Promise<void>;
  sweep(keep: ReadonlySet<string>): Promise<void>;
}

export const draftAttachmentKey = (draft: string, attachment: string) =>
  JSON.stringify([draft, attachment]);

/** Origin-local backing for one tab's Draft owner, never for archives. */
export function draftAttachmentDB(tab: string): DraftAttachmentDB {
  const name = "attachments";
  let opening: Promise<IDBDatabase> | undefined;
  const open = () =>
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = globalThis.indexedDB.open("otk.draft-attachments.v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore(name);
      request.onerror = () => reject(request.error);
      request.onblocked = () =>
        reject(new Error("Draft attachment storage blocked"));
      request.onsuccess = () => {
        const db = request.result;
        const retire = () => {
          opening = undefined;
          db.close();
        };
        db.onversionchange = retire;
        db.onclose = retire;
        resolve(db);
      };
    }).catch((error) => {
      opening = undefined;
      throw error;
    });
  const transaction = async <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, value: (result: T) => void) => void,
  ): Promise<T> => {
    const db = await open();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(name, mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Attachment write aborted"));
      run(tx.objectStore(name), (result) => value = result);
    });
  };
  return {
    put: (draft, attachment, bytes) =>
      transaction("readwrite", (store) => {
        store.put(bytes, [tab, draft, attachment]);
      }),
    get: (draft, attachment) =>
      transaction("readonly", (store, value) => {
        const request = store.get([tab, draft, attachment]);
        request.onsuccess = () => value(request.result);
      }),
    remove: (draft, attachment) =>
      transaction("readwrite", (store) => {
        store.delete([tab, draft, attachment]);
      }),
    sweep: (keep) =>
      transaction("readwrite", (store) => {
        const range = IDBKeyRange.bound([tab], [tab, []], true, true);
        const request = store.openKeyCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const [, draft, attachment] = cursor.primaryKey as string[];
          if (!keep.has(draftAttachmentKey(draft, attachment))) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        };
      }),
  };
}
