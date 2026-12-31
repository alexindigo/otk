// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { tryStorageOperation } from "./browser-storage.ts";

export const DISCOVERED_TAB = "discovered";
export type RememberedTaskSession = { id: string; closeRevision?: number };
export const REMEMBERED_TASK_LIMIT = 200;

/** Entries are ordered oldest first; malformed or taskless hints never persist. */
function rememberedTaskSessions(
  value: unknown,
): Map<string, RememberedTaskSession> {
  const entries = new Map<string, RememberedTaskSession>();
  if (!Array.isArray(value)) return entries;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [task, saved] = pair;
    if (
      typeof task !== "string" || !task || task === DISCOVERED_TAB ||
      !saved || typeof saved !== "object" || Array.isArray(saved) ||
      typeof saved.id !== "string" || !saved.id ||
      saved.closeRevision !== undefined &&
        (typeof saved.closeRevision !== "number" ||
          !Number.isSafeInteger(saved.closeRevision) || saved.closeRevision < 0)
    ) continue;
    entries.delete(task);
    entries.set(task, {
      id: saved.id,
      ...(saved.closeRevision !== undefined && {
        closeRevision: saved.closeRevision,
      }),
    });
    if (entries.size > REMEMBERED_TASK_LIMIT) {
      entries.delete(entries.keys().next().value!);
    }
  }
  return entries;
}

export function readRememberedTaskSessions(
  storage: Storage | null,
  key: string,
): Map<string, RememberedTaskSession> {
  const text = storage && tryStorageOperation(() => storage.getItem(key));
  if (!text) return new Map();
  try {
    return rememberedTaskSessions(parseJson(text));
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return new Map();
  }
}

export function writeRememberedTaskSessions(
  storage: Storage | null,
  key: string,
  entries: ReadonlyMap<string, RememberedTaskSession>,
): void {
  if (!storage) return;
  const text = JSON.stringify([...rememberedTaskSessions([...entries])]);
  tryStorageOperation(() => storage.setItem(key, text));
}
