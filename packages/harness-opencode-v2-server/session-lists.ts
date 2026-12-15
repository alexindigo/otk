// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionsListInput, SessionsListResult } from "@otk/contract";
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import { settleSessionListRead } from "./generation-read.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { metadata, reportedSession } from "./metadata.ts";
import type { V2Client } from "./client.ts";
import type { V2NativeDb } from "./native-db.ts";
import { withSessionActivity } from "./recency.ts";

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 200;

/** Directory, all/root/parent selection and continuation fence of a native list. */
export interface SessionListInput {
  directory: string;
  parentID?: string | null;
  query?: SessionsListInput["query"];
  before?: SessionsListInput["cursor"];
  limit?: SessionsListInput["limit"];
}

export interface SessionListResult {
  items: ReturnType<typeof metadata>[];
  older: string | null;
  generation: string;
}

export function sessionListKey(input: SessionListInput): string {
  return JSON.stringify([
    input.directory,
    input.parentID === undefined
      ? ["all"]
      : input.parentID === null
      ? ["roots"]
      : ["parent", input.parentID],
    input.query ?? "",
    input.limit ?? DEFAULT_LIST_LIMIT,
    input.before ?? null,
  ]);
}
type Cursor = {
  scope: string;
  generation: string;
  mode: string;
  updated: number;
  id: string;
};
type ListSource = {
  client: V2Client;
  db: V2NativeDb | undefined;
  check?: () => void;
};

export function sessionListScope({
  workspace,
  parentID,
  rootsOnly,
  query,
  cursor,
  limit,
}: SessionsListInput): SessionListInput {
  const directory = workspace?.path;
  if (
    workspace && workspace.kind !== "directory" ||
    directory === undefined && parentID === undefined
  ) {
    throw new HarnessError(
      "params",
      "A session directory or parent is required.",
    );
  }
  if (parentID) ids.decode(parentID);
  return {
    // Parent-scoped reads ignore directory, including across checkouts.
    directory: directory ?? "",
    parentID: parentID ?? (rootsOnly ? null : undefined),
    query,
    before: cursor,
    limit,
  };
}

export function sessionListFacts(page: SessionListResult): SessionsListResult {
  return {
    items: page.items.map(reportedSession),
    sourceGeneration: page.generation,
    ...(page.older === null ? {} : { cursor: page.older }),
  };
}

export class V2SessionLists {
  #generation = crypto.randomUUID();
  #pages = new Map<string, SessionListResult>();
  #dataVersion?: number;
  reset(): void {
    this.#generation = crypto.randomUUID();
    this.#pages.clear();
    this.#dataVersion = undefined;
  }
  invalidate(): void {
    this.#pages.clear();
  }
  read(
    input: SessionListInput,
    client: V2Client,
    db: V2NativeDb | undefined,
    signal: AbortSignal,
  ): Promise<SessionListResult> {
    return this.readFrom(input, signal, () => ({ client, db }));
  }
  readFrom(
    input: SessionListInput,
    signal: AbortSignal,
    prepare: () => ListSource | Promise<ListSource>,
  ): Promise<SessionListResult> {
    return settleSessionListRead({
      signal,
      generation: () => this.#generation,
      read: async (_, acceptSource) => {
        const prepared = prepare();
        const source = prepared instanceof Promise ? await prepared : prepared;
        signal.throwIfAborted();
        source.check?.();
        const generation = acceptSource();
        const result = await this.#read(input, source, signal, generation);
        signal.throwIfAborted();
        if (generation === this.#generation) source.check?.();
        return result;
      },
      store: (result) => {
        const key = sessionListKey(input);
        if (this.#pages.get(key) === result) return;
        // A bounded speculative cache is not a population catalog.
        if (this.#pages.size >= 32) {
          this.#pages.delete(this.#pages.keys().next().value!);
        }
        this.#pages.set(key, result);
      },
      retiredContinuation: input.before
        ? () => new Error("Session list authority changed")
        : undefined,
    });
  }
  async #read(
    input: SessionListInput,
    { client, db }: ListSource,
    signal: AbortSignal,
    generation: string,
  ): Promise<SessionListResult> {
    if (db) {
      const version = db.dataVersion();
      if (version !== this.#dataVersion) this.invalidate();
      this.#dataVersion = version;
    }
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    if (
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT
    ) {
      throw new OperationFailure(
        "rejected",
        "native.rejected",
        new HarnessError("params", "Invalid session list size"),
      );
    }
    const scope = sessionListKey({ ...input, before: undefined }),
      mode = db ? `sql:${db.identity}` : "api";
    let cursor: Cursor | undefined;
    if (input.before) {
      try {
        cursor = JSON.parse(
          new TextDecoder().decode(
            Uint8Array.from(atob(input.before), (c) => c.charCodeAt(0)),
          ),
        );
        if (
          !cursor || cursor.scope !== scope ||
          cursor.generation !== generation || cursor.mode !== mode ||
          !Number.isFinite(cursor.updated) || typeof cursor.id !== "string"
        ) throw new Error();
      } catch {
        throw new OperationFailure(
          "rejected",
          "native.rejected",
          new HarnessError(
            "params",
            "Session list cursor no longer matches this source generation",
          ),
        );
      }
    }
    const cached = this.#pages.get(sessionListKey(input));
    if (cached) return cached;
    let items: SessionListResult["items"], next: string | undefined;
    if (db) {
      // One lookahead disambiguates a full terminal page; never enumerates successors.
      const rows = db.list(
        input,
        cursor,
        Math.min(limit + 1, MAX_LIST_LIMIT),
      );
      items = rows.slice(0, limit);
      if (
        rows.length > limit ||
        limit === MAX_LIST_LIMIT && rows.length === limit
      ) next = "sql";
    } else {
      // Native pages are metadata-ordered, not activity-ordered. Each demanded
      // page scans bounded scalar pages and retains only its top K + lookahead.
      const candidates: SessionListResult["items"] = [];
      let native: string | undefined;
      do {
        const response = await client.read(
          (api) =>
            api.session.list(
              native ? { cursor: native, limit: MAX_LIST_LIMIT } : {
                directory: typeof input.parentID === "string"
                  ? undefined
                  : input.directory,
                search: input.query,
                parentID: input.parentID === null
                  ? "null"
                  : input.parentID
                  ? ids.decode(input.parentID)
                  : undefined,
                limit: MAX_LIST_LIMIT,
                order: "desc",
              },
              { signal },
            ),
          signal,
          "interactive",
        );
        for (const raw of response.data) {
          const row = metadata(
            await withSessionActivity(client, raw, signal, "bulk"),
          );
          const nativeID = ids.decode(row.id);
          if (
            cursor &&
            (row.timeUpdated > cursor.updated ||
              row.timeUpdated === cursor.updated && nativeID >= cursor.id)
          ) continue;
          const existing = candidates.findIndex((value) => value.id === row.id);
          if (existing >= 0) candidates.splice(existing, 1);
          candidates.push(row);
          candidates.sort((a, b) =>
            b.timeUpdated - a.timeUpdated ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
          );
          if (candidates.length > limit + 1) candidates.pop();
        }
        const after = response.cursor.next ?? undefined;
        if (after && (after === native || !response.data.length)) {
          throw new Error("Native session list cursor did not advance");
        }
        native = after;
      } while (native);
      items = candidates.slice(0, limit);
      next = candidates.length > limit ? "api" : undefined;
    }
    signal.throwIfAborted();
    if (db && db.fileIdentity() !== db.identity) {
      throw new Error("Session list authority changed");
    }
    const last = items.at(-1);
    const older = next && last
      ? btoa(
        Array.from(
          new TextEncoder().encode(
            JSON.stringify({
              scope,
              generation,
              mode,
              updated: last.timeUpdated,
              id: ids.decode(last.id),
            }),
          ),
          (n) => String.fromCharCode(n),
        ).join(""),
      )
      : null;
    return { items, older, generation };
  }
}
