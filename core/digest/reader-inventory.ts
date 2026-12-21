// SPDX-License-Identifier: LGPL-3.0-only
import type { ReaderReportInput } from "@otk/contract";
import type { DigestSessionRecord } from "@otk/store";

export function currentInstanceInventory(
  report: ReaderReportInput["complete"],
): ReadonlySet<string> | undefined {
  const scope = report?.scope;
  if (
    report?.authority !== "current" || !scope || typeof scope !== "object" ||
    !("kind" in scope) || scope.kind !== "instance"
  ) return;
  return new Set(report.ids);
}

/** Keep newer live observations and existing tombstones. */
export function missingReaderSessions(
  present: ReadonlySet<string>,
  admitted: ReadonlyMap<string, number>,
  rows: readonly Pick<DigestSessionRecord, "id" | "revision" | "deleted_at">[],
  observed?: ReadonlySet<string>,
): string[] {
  return rows.filter(function absent(row) {
    return row.deleted_at === null && admitted.get(row.id) === row.revision &&
      !present.has(row.id) && !observed?.has(row.id);
  }).map(function identity(row) {
    return row.id;
  });
}
