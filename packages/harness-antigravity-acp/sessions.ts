// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { SessionFact, SessionsListInput } from "@otk/contract";
import {
  AdapterFailure,
  expectObject,
  expectText,
  object,
  text,
} from "./acp.ts";
import { antigravitySessionID as ids } from "./ids.ts";

export function session(value: unknown): SessionFact {
  const row = expectObject(value);
  const directory = expectText(row.cwd);
  if (!absoluteDirectory(directory)) {
    throw new Error("Invalid ACP session directory");
  }
  const timestamp = Date.parse(text(row.updatedAt) ?? "");
  return {
    id: ids.encode(expectText(row.sessionId)),
    workspace: { kind: "directory", path: directory },
    nativeProject: directory,
    title: text(row.title) || "Untitled session",
    updated: Number.isFinite(timestamp) ? timestamp : undefined,
    archived: false,
  };
}

function absoluteDirectory(directory: string): boolean {
  return directory.startsWith("/") && !directory.includes("\0");
}

export function listedSession(value: unknown): SessionFact | undefined {
  const row = object(value);
  const id = text(row?.sessionId), directory = text(row?.cwd);
  if (
    !id || !id.isWellFormed() || !directory || !absoluteDirectory(directory)
  ) {
    return;
  }
  return session(row);
}

export type ListScan = { skipped: boolean };

export function requireCompleteList(scan: ListScan) {
  if (scan.skipped) {
    throw new AdapterFailure(
      "native.unavailable",
      "ACP session list skipped malformed entries",
      "unavailable",
    );
  }
}

export async function* nativeList(
  read: (params: Record<string, string>) => Promise<unknown>,
  directory?: string,
  scan?: ListScan,
): AsyncGenerator<SessionFact> {
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = expectObject(
      await read({
        ...(directory ? { cwd: directory } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (!Array.isArray(result.sessions)) {
      throw new Error("Invalid ACP session list");
    }
    if (result.nextCursor != null && typeof result.nextCursor !== "string") {
      throw new Error("Invalid ACP session cursor");
    }
    for (const value of result.sessions) {
      const listed = listedSession(value);
      if (listed) yield listed;
      else if (scan) scan.skipped = true;
    }
    cursor = text(result.nextCursor) || undefined;
    if (cursor) {
      if (visited.has(cursor)) {
        throw new Error("ACP session list did not advance");
      }
      visited.add(cursor);
    }
  } while (cursor);
}

function compare(a: SessionFact, b: SessionFact): number {
  return (b.updated ?? 0) - (a.updated ?? 0) || b.id.localeCompare(a.id);
}

export async function sessionPage(
  input: SessionsListInput,
  generation: string,
  sessions: AsyncIterable<SessionFact>,
) {
  const limit = input.limit ?? 20;
  if (
    !Number.isSafeInteger(limit) || limit < 1 || limit > 200
  ) {
    throw new AdapterFailure("params", "Invalid session list size");
  }
  const directory = input.workspace?.path;
  const scope = JSON.stringify([directory, input.parentID, input.query]);
  let after: SessionFact | undefined;
  if (input.cursor) {
    try {
      const [g, s, id, updated] = parseJson<
        [string, string, SessionFact["id"], number]
      >(input.cursor);
      if (
        g !== generation || s !== scope || !ids.is(id) ||
        !Number.isFinite(updated)
      ) {
        throw new Error();
      }
      after = { id, updated };
    } catch {
      throw new AdapterFailure("params", "Session list authority changed");
    }
  }
  const best: SessionFact[] = [];
  if (typeof input.parentID !== "string") {
    const query = input.query?.toLocaleLowerCase();
    for await (const row of sessions) {
      if (
        directory !== undefined && row.workspace?.path !== directory ||
        after && compare(row, after) <= 0 ||
        query && !row.title?.toLocaleLowerCase().includes(query) ||
        best.some((item) => item.id === row.id)
      ) continue;
      best.push(row);
      best.sort(compare);
      if (best.length > limit + 1) best.pop();
    }
  }
  const items = best.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    cursor: best.length > limit && last
      ? JSON.stringify([generation, scope, last.id, last.updated ?? 0])
      : undefined,
  };
}
