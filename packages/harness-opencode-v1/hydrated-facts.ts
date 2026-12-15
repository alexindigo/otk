// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFact, SessionID, Storage } from "@otk/contract";
import type { mapIndex } from "./map.ts";

type NativeRow = ReturnType<typeof mapIndex>;

export function hydratedFacts(storage?: Storage) {
  function key(id: string): string {
    return `native-session/${id}`;
  }
  return {
    async remember(
      rows: readonly NativeRow[],
      signal: AbortSignal,
    ): Promise<void> {
      if (!rows.length || !storage) return;
      await storage.batch({
        writes: rows.map(function record(row) {
          const value: SessionFact = {
            id: row.id as SessionID,
            parentID: row.parentID as SessionID | undefined,
            workspace: { kind: "directory", path: row.directory },
            nativeProject: row.projectID,
            checkoutRoot: row.checkoutRoot,
            title: row.title,
            agent: row.agent,
            created: row.timeCreated,
            updated: row.timeUpdated,
            archived: row.archived,
          };
          return { kind: "put" as const, key: key(row.id), value };
        }),
      }, { signal });
    },
    async forget(id: string, signal: AbortSignal): Promise<void> {
      await storage?.delete({ key: key(id) }, { signal });
    },
    async read(
      id: string,
      signal: AbortSignal,
    ): Promise<NativeRow | undefined> {
      if (!storage) return;
      const { value } = await storage.get({ key: key(id) }, { signal });
      if (value === undefined) return;
      const fact = value as SessionFact;
      if (fact?.id !== id || fact.workspace?.kind !== "directory") return;
      return {
        id,
        directory: fact.workspace.path ?? "",
        parentID: fact.parentID,
        projectID: fact.nativeProject ?? "",
        title: fact.title ?? "",
        checkoutRoot: fact.checkoutRoot,
        agent: fact.agent,
        timeCreated: fact.created ?? 0,
        timeUpdated: fact.updated ?? 0,
        archived: fact.archived ?? false,
        status: "idle",
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      };
    },
  };
}
