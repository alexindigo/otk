// SPDX-License-Identifier: LGPL-3.0-only
const encodeBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const decodeBase64 = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
import { parseJson } from "@otk/json";
import {
  LEGACY_BRANCH_PREFIX,
  legacyBranchKey,
  randomID,
  SAVED_BRANCH_CHUNK,
  SAVED_BRANCH_LIST_PAGE,
  type SavedBranchSummary,
  sha256,
} from "@otk/protocol";
import type { Rpc } from "./rpc.ts";
import type { RequestOptions } from "./requests.ts";

type StorageOwner = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "length" | "key"
>;
type LegacyMetadata =
  & Pick<
    SavedBranchSummary,
    "id" | "boundary" | "created" | "pending" | "committedAt"
  >
  & { session: { id: string } };
type Record = { type: string; value: unknown };
export interface SavedBranchRepository {
  profileID?(): string;
  list(sessionID: string, signal?: AbortSignal): Promise<SavedBranchSummary[]>;
  read(branch: SavedBranchSummary, signal?: AbortSignal): Promise<Record[]>;
  capture(
    sessionID: string,
    id: string,
    boundary: string,
    created: number,
    drafts: readonly unknown[],
    signal: AbortSignal,
    restoredIDs?: string[],
    stage?: string,
  ): Promise<SavedBranchSummary>;
  addDraft(id: string, draft: unknown): Promise<boolean>;
  summary(id: string): Promise<SavedBranchSummary | null>;
  remove(id: string, options?: RequestOptions): Promise<null>;
  settle(id: string): Promise<null>;
  importLegacy(
    decode: (raw: string) => LegacyMetadata,
    fail: (cause: unknown) => void,
  ): Promise<void>;
}

/** One profile scope per browser and exact configured server. No body fallback. */
export function createSavedBranchRepository(
  storage: StorageOwner | null,
): (server: string, rpc: Rpc) => SavedBranchRepository {
  const scopes = new Map<string, string>();
  const profile = (server: string): string => {
    const current = scopes.get(server);
    if (current) return current;
    const key = `otk.saved-branch-scope.v1:${server}`;
    const before = storage?.getItem(key);
    if (before && /^[a-f\d-]{36}$/.test(before)) {
      scopes.set(server, before);
      return before;
    }
    const id = randomID();
    storage?.setItem(key, id);
    // Concurrent tabs may have established a different profile before readback.
    const confirmed = storage?.getItem(key);
    if (!confirmed || !/^[a-f\d-]{36}$/.test(confirmed)) {
      throw new Error("Browser saved-branch access could not be retained");
    }
    scopes.set(server, confirmed);
    return confirmed;
  };

  const enumerate = () =>
    Array.from(
      { length: storage?.length ?? 0 },
      (_, i) => storage?.key(i),
    )
      .filter((key): key is string =>
        key?.startsWith(LEGACY_BRANCH_PREFIX) === true
      );
  const transfer = async (
    data: Uint8Array,
    next: (
      p: { offset: number; data: string; last: boolean },
    ) => Promise<unknown>,
  ) => {
    for (let offset = 0; offset < data.length; offset += SAVED_BRANCH_CHUNK) {
      const end = Math.min(data.length, offset + SAVED_BRANCH_CHUNK);
      await next({
        offset,
        data: encodeBase64(data.subarray(offset, end)),
        last: end === data.length,
      });
    }
  };
  const encoder = new TextEncoder();
  return (server: string, rpc: Rpc) => ({
    profileID() {
      return profile(server);
    },
    async list(sessionID: string, signal?: AbortSignal) {
      const ref = { profile: profile(server), sessionID };
      const result: SavedBranchSummary[] = [];
      let after: SavedBranchSummary | undefined;
      for (;;) {
        const rows = await rpc.call("savedBranches.list", {
          ...ref,
          ...(after ? { after: { id: after.id, created: after.created } } : {}),
        }, { signal });
        result.push(...rows);
        after = rows.at(-1);
        if (rows.length < SAVED_BRANCH_LIST_PAGE) return result;
      }
    },
    async read(branch: SavedBranchSummary, signal?: AbortSignal) {
      const ref = { profile: profile(server), id: branch.id };
      const records: Record[] = [];
      for (let ordinal = 0; ordinal < branch.records; ordinal++) {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const parts: string[] = [];
        let offset = 0;
        for (;;) {
          const chunk = await rpc.call("savedBranches.read", {
            ...ref,
            ordinal,
            offset,
          }, { signal });
          if (!chunk) throw new Error("Saved branch no longer exists");
          const data = decodeBase64(chunk.data);
          offset += data.length;
          parts.push(decoder.decode(data, { stream: !chunk.last }));
          if (chunk.last) {
            const text = parts.join("");
            records.push({
              type: chunk.type,
              value: chunk.type === "legacy" ? text : parseJson(text),
            });
            break;
          }
        }
      }
      return records;
    },
    async capture(
      sessionID: string,
      id: string,
      boundary: string,
      created: number,
      drafts: readonly unknown[],
      signal: AbortSignal,
      restoredIDs?: string[],
      stage?: string,
    ) {
      const ref = { profile: profile(server), id };
      try {
        await rpc.call("savedBranches.begin", {
          ...ref,
          sessionID,
          boundary,
          created,
          restoredIDs,
          stage,
        }, { signal });
        for (const [ordinal, draft] of drafts.entries()) {
          await transfer(
            encoder.encode(JSON.stringify(draft)),
            (chunk) =>
              rpc.call("savedBranches.draftChunk", {
                ...ref,
                ...chunk,
                ordinal,
                type: "draft",
              }, { signal }),
          );
        }
        return await rpc.call("savedBranches.capture", {
          ...ref,
          sessionID,
          drafts: drafts.length,
        }, { signal });
      } catch (cause) {
        void rpc.call("savedBranches.cancel", ref).catch(() => {});
        throw cause;
      }
    },
    async addDraft(id: string, draft: unknown) {
      const ref = { profile: profile(server), id };
      const branch = await rpc.call("savedBranches.summary", ref);
      if (!branch) return false;
      const edit = randomID();
      await transfer(
        encoder.encode(JSON.stringify(draft)),
        (chunk) =>
          rpc.call("savedBranches.draftChunk", {
            ...ref,
            ...chunk,
            ordinal: branch.records,
            type: "draft",
            edit,
          }),
      );
      return true;
    },
    summary: (id: string) =>
      rpc.call("savedBranches.summary", { profile: profile(server), id }),
    remove: (id: string, options?: RequestOptions) =>
      rpc.call(
        "savedBranches.delete",
        { profile: profile(server), id },
        options,
      ),
    settle: (id: string) =>
      rpc.call("savedBranches.settle", { profile: profile(server), id }),
    async importLegacy(
      decode: (raw: string) => LegacyMetadata,
      fail: (cause: unknown) => void,
    ) {
      if (!storage) return;
      for (const legacyKey of enumerate()) {
        try {
          const identity = legacyBranchKey(legacyKey);
          if (identity.server !== server) continue;
          const raw = storage.getItem(legacyKey);
          if (raw === null) continue;
          const branch = decode(raw);
          if (
            branch.id !== identity.id || branch.session.id !== identity.session
          ) throw new Error("Saved branch identity does not match its key");
          const ref = {
            profile: profile(server),
            legacyKey,
            digest: await sha256(raw),
          };
          const receipt = await rpc.call("savedBranches.importBegin", {
            ...ref,
            id: branch.id,
            sessionID: branch.session.id,
            boundary: branch.boundary,
            created: branch.created,
            pending: branch.pending,
            committedAt: branch.committedAt,
          });
          if (receipt.state === "staging") {
            await transfer(
              encoder.encode(raw),
              (chunk) =>
                rpc.call("savedBranches.importChunk", { ...ref, ...chunk }),
            );
            await rpc.call("savedBranches.importFinish", ref);
          }
          const verified = await rpc.call("savedBranches.importStatus", ref);
          if (
            verified?.id === receipt.id && verified.state !== "staging" &&
            storage.getItem(legacyKey) === raw
          ) {
            storage.removeItem(legacyKey);
          }
        } catch (cause) {
          fail(cause);
        }
      }
    },
  });
}
