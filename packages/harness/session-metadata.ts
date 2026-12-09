// SPDX-License-Identifier: LGPL-3.0-only
import { MAX_SESSION_LIST_SIZE, type SessionMetadata } from "@otk/protocol";
import type { ProviderReadCodec, ProviderReadPort } from "./provider-reads.ts";

/** IDs are harness-qualified. Omitted scope selects the whole native catalog. */
export type SessionMetadataScope =
  | { kind: "all" }
  | { kind: "directory"; directory: string }
  | { kind: "children"; parentID: string }
  | { kind: "session"; sessionID: string };

export interface SessionMetadataPageRequest {
  scope?: SessionMetadataScope;
  cursor?: string;
  limit: number;
}

/** Only a terminal page proves coverage. Unproven without a cursor is failure. */
export type SessionMetadataPage =
  & { rows: SessionMetadata[] }
  & (
    | { coverage: "proven"; cursor?: never }
    | { coverage: "unproven"; cursor?: string }
  );

export interface SessionMetadataReadKinds {
  "sessions.metadata": {
    input: SessionMetadataPageRequest;
    result: SessionMetadataPage;
    chunk: SessionMetadataPage;
  };
}

export function unprovenSessionMetadata(): SessionMetadataPage {
  return { rows: [], coverage: "unproven" };
}

/** Use the credited transient read channel, not the digest publication path. */
export const sessionMetadataReadCodec: ProviderReadCodec<"sessions.metadata"> =
  {
    *chunks(value, rows) {
      for (let at = 0; at < value.rows.length || at === 0; at += rows) {
        yield { ...value, rows: value.rows.slice(at, at + rows) };
      }
    },
    create() {
      let value: SessionMetadataPage | undefined;
      return {
        append(chunk) {
          if (
            value &&
            (chunk.cursor !== value.cursor || chunk.coverage !== value.coverage)
          ) {
            throw new Error(
              "Session metadata authority changed during transfer",
            );
          }
          if (value) value.rows.push(...chunk.rows);
          else value = { ...chunk, rows: [...chunk.rows] };
        },
        finish() {
          return value ?? unprovenSessionMetadata();
        },
      };
    },
  };

export async function readSessionMetadata(
  provider: ProviderReadPort | undefined,
  page: SessionMetadataPageRequest,
  signal?: AbortSignal,
): Promise<SessionMetadataPage> {
  signal?.throwIfAborted();
  if (!provider) return unprovenSessionMetadata();
  try {
    const result = await provider.read("sessions.metadata", page, {
      owner: `session-metadata:${crypto.randomUUID()}`,
      priority: "background",
      signal,
    });
    signal?.throwIfAborted();
    return result;
  } catch {
    signal?.throwIfAborted();
    return unprovenSessionMetadata();
  }
}

function scopeKey(scope: SessionMetadataScope): string {
  switch (scope.kind) {
    case "all":
      return "all";
    case "directory":
      return JSON.stringify([scope.kind, scope.directory]);
    case "children":
      return JSON.stringify([scope.kind, scope.parentID]);
    case "session":
      return JSON.stringify([scope.kind, scope.sessionID]);
  }
}

/** The immutable ID keyset exhausts a scope even when its rows change recency. */
export class SessionMetadataPager {
  #authority?: { native: object; source: string; generation: string };

  /** A failed refresh can only revoke the authority it began against. */
  retireOnProofFailure(): () => void {
    const authority = this.#authority;
    return () => {
      if (this.#authority === authority) this.#authority = undefined;
    };
  }

  read(
    input: SessionMetadataPageRequest,
    native: object,
    source: string,
    decodeID: (id: string) => string,
    query: (
      scope: SessionMetadataScope,
      beforeID: string | undefined,
      limit: number,
    ) => SessionMetadata[],
  ): SessionMetadataPage {
    const { cursor, limit } = input;
    if (
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SESSION_LIST_SIZE
    ) {
      return unprovenSessionMetadata();
    }
    const scope: SessionMetadataScope = input.scope ?? { kind: "all" };
    const key = scopeKey(scope);
    if (!key) return unprovenSessionMetadata();
    let authority = this.#authority;
    if (
      !authority || authority.native !== native || authority.source !== source
    ) {
      this.#authority = undefined;
      if (cursor !== undefined) return unprovenSessionMetadata();
      authority = { native, source, generation: crypto.randomUUID() };
    }
    let beforeID: string | undefined;
    if (cursor !== undefined) {
      try {
        const [generation, boundScope, id] = JSON.parse(
          new TextDecoder().decode(
            Uint8Array.from(atob(cursor), (c) => c.charCodeAt(0)),
          ),
        );
        if (
          generation !== authority.generation || boundScope !== key ||
          typeof id !== "string"
        ) return unprovenSessionMetadata();
        beforeID = decodeID(id);
      } catch {
        return unprovenSessionMetadata();
      }
    }
    // One lookahead distinguishes a full terminal page from a partial page.
    const rows = query(scope, beforeID, limit + 1);
    this.#authority = authority;
    if (rows.length <= limit) return { rows, coverage: "proven" };
    rows.pop();
    const last = rows.at(-1)!;
    const bytes = new TextEncoder().encode(JSON.stringify([
      authority.generation,
      key,
      last.id,
    ]));
    return {
      rows,
      cursor: btoa(
        Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""),
      ),
      coverage: "unproven",
    };
  }
}

/** Both SQLite schemas expose these same native scalar columns, aliased as s. */
export function sessionMetadataWhere(
  scope: SessionMetadataScope,
  beforeID: string | undefined,
  decodeID: (id: string) => string,
): { where: string; values: string[] } {
  const filters: string[] = [];
  const values: string[] = [];
  switch (scope.kind) {
    case "all":
      break;
    case "directory":
      filters.push("s.directory=?");
      values.push(scope.directory);
      break;
    case "children":
      filters.push("s.parent_id=?");
      values.push(decodeID(scope.parentID));
      break;
    case "session":
      filters.push("s.id=?");
      values.push(decodeID(scope.sessionID));
      break;
  }
  if (beforeID !== undefined) {
    filters.push("s.id<?");
    values.push(beforeID);
  }
  return {
    where: filters.length ? `WHERE ${filters.join(" AND ")}` : "",
    values,
  };
}
