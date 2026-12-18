// SPDX-License-Identifier: LGPL-3.0-only
import type { DatabaseSync } from "node:sqlite";
import type { SessionIdentity } from "./types.ts";

/** Restore scalar placement from the OTK digest index, not transcript history. */
export async function persistedProjectIdentities(
  sql: Pick<DatabaseSync, "prepare">,
  ids: readonly string[],
  nativeBatch: number,
  readNative: (missing: readonly string[]) => Promise<SessionIdentity[]>,
): Promise<SessionIdentity[]> {
  if (!ids.length) return [];
  const keys = [...new Set(ids)];
  const columns = new Set(
    sql.prepare("PRAGMA table_info(digest_sessions)").all().map((row) =>
      String(row.name)
    ),
  );
  const parentColumn = columns.has("parent_id")
    ? "s.parent_id"
    : "NULL AS parent_id";
  const archivedColumn = columns.has("archived")
    ? "s.archived"
    : "NULL AS archived";
  const rows = sql.prepare(`
    SELECT s.id, s.directory, s.project_id, ${parentColumn}, ${archivedColumn}, s.deleted_at
    FROM json_each(?) AS demand
    JOIN digest_sessions AS s ON s.id = demand.value
  `).all(JSON.stringify(keys)) as {
    id: string;
    directory: string;
    project_id: string;
    parent_id: string | null;
    archived: number | null;
    deleted_at: number | null;
  }[];
  const known = new Set(rows.map(({ id }) => id));
  const missing = keys.filter((id) => !known.has(id)).slice(0, nativeBatch);
  const requested = new Set(missing);
  return [
    ...rows.flatMap(
      ({ id, directory, project_id, parent_id, archived, deleted_at }) =>
        deleted_at === null
          ? [{
            id,
            directory,
            projectID: project_id,
            ...(parent_id != null ? { parentID: String(parent_id) } : {}),
            ...(archived ? { archived: true } : {}),
          }]
          : [],
    ),
    ...(missing.length ? await readNative(missing) : []).filter(({ id }) =>
      requested.has(id)
    ),
  ];
}
