// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type {
  SelectionFact,
  SessionFact,
  SessionID,
  SessionsListInput,
  SessionsListResult,
} from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import { codexSessionID as ids } from "./ids.ts";
import {
  expectObject,
  finite,
  list,
  object,
  type ObjectValue,
  text,
} from "./values.ts";

/** Codex lists only its own interactive kinds unless every kind is named. */
export const rootKinds = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "unknown",
] as const;
const childKinds = [
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
] as const;

const titleLimit = 120;
/** Codex accepts at most this many named threads in one request. */
const namedLimit = 100;

type Read = (method: string, params: ObjectValue) => Promise<unknown>;

export function threadTitle(thread: ObjectValue): string {
  const line = (text(thread.name) ?? text(thread.preview) ?? "")
    .trim().split("\n", 1)[0];
  if (!line) return "Untitled session";
  const letters = [...line];
  return letters.length > titleLimit
    ? `${letters.slice(0, titleLimit - 3).join("")}...`
    : line;
}

export function selectionFact(
  provider: unknown,
  model: unknown,
  effort: unknown,
): SelectionFact {
  const name = text(model), variant = text(effort);
  return {
    ...(name && { model: { provider: text(provider), model: name } }),
    ...(variant && { variant }),
  };
}

/** A thread never says whether it is archived; the caller must know. */
export function sessionFact(value: unknown, archived: boolean): SessionFact {
  const thread = expectObject(value);
  const directory = text(thread.cwd), parent = text(thread.parentThreadId);
  const created = finite(thread.createdAt), updated = finite(thread.updatedAt);
  return {
    id: ids.encode(text(thread.id) ?? ""),
    ...(directory && {
      workspace: { kind: "directory", path: directory },
      nativeProject: directory,
    }),
    title: threadTitle(thread),
    ...(parent && { parentID: ids.encode(parent) }),
    created: created === undefined ? undefined : created * 1000,
    updated: updated === undefined ? undefined : updated * 1000,
    archived,
    selection: selectionFact(
      thread.modelProvider,
      thread.model,
      thread.reasoningEffort,
    ),
  };
}

type Cursor = [scope: string, archived: boolean, native: string | null];

function decodeCursor(value: string, scope: string): Cursor {
  try {
    const [from, archived, native] = parseJson<Cursor>(value);
    if (
      from === scope && typeof archived === "boolean" &&
      (native === null || typeof native === "string")
    ) return [from, archived, native];
  } catch { /* Refused below. */ }
  throw new AdapterFailure("params", "That session list has changed.");
}

/** Newest first, with archived threads after all others: Codex serves the two
 * as separate lists and does not mark their rows. */
export async function sessionPage(
  read: Read,
  input: SessionsListInput,
): Promise<SessionsListResult> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new AdapterFailure("params", "Invalid session list size");
  }
  const parent = input.parentID && ids.decode(input.parentID);
  const directory = input.workspace?.path;
  const scope = JSON.stringify([
    directory,
    parent,
    input.rootsOnly,
    input.query,
  ]);
  let [, archived, native]: Cursor = input.cursor
    ? decodeCursor(input.cursor, scope)
    : [scope, false, null];
  const items: SessionFact[] = [];
  for (;;) {
    const page = expectObject(
      await read("thread/list", {
        limit: limit - items.length,
        cursor: native,
        archived,
        sortKey: "updated_at",
        modelProviders: [],
        sourceKinds: input.rootsOnly
          ? rootKinds
          : [...rootKinds, ...childKinds],
        ...(directory && { cwd: directory }),
        ...(parent && { parentThreadId: parent }),
        ...(input.query && { searchTerm: input.query }),
      }),
    );
    for (const row of list(page.data)) items.push(sessionFact(row, archived));
    native = text(page.nextCursor) ?? null;
    if (native === null) {
      if (archived) return { items };
      archived = true;
    }
    if (items.length >= limit) {
      const cursor: Cursor = [scope, archived, native];
      return { items, cursor: JSON.stringify(cursor) };
    }
  }
}

export async function childSessions(
  read: Read,
  id: SessionID,
): Promise<SessionFact[]> {
  const items: SessionFact[] = [];
  let cursor: string | undefined;
  do {
    const page = await sessionPage(read, { parentID: id, limit: 200, cursor });
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return items;
}

/** Exact threads by ID; one that Codex does not list is left out. */
export async function namedSessions(
  read: Read,
  keys: readonly SessionID[],
): Promise<SessionFact[]> {
  const threads = [...new Set(keys)].filter((id) => ids.is(id)).map((id) =>
    ids.decode(id)
  );
  const items: SessionFact[] = [];
  for (let start = 0; start < threads.length; start += namedLimit) {
    const includedThreadIds = threads.slice(start, start + namedLimit);
    for (const archived of [false, true]) {
      const page = object(
        await read("thread/list", {
          includedThreadIds,
          limit: namedLimit,
          archived,
          modelProviders: [],
          sourceKinds: [...rootKinds, ...childKinds],
        }),
      );
      for (const row of list(page?.data)) {
        items.push(sessionFact(row, archived));
      }
    }
  }
  return items;
}
