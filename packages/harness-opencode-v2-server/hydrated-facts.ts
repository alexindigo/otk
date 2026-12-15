// SPDX-License-Identifier: LGPL-3.0-only
import type { Storage } from "@otk/contract";
import type { DiscoveredService } from "./discovery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import type { SessionFacts } from "./metadata.ts";

interface HydratedFacts {
  remember(rows: readonly SessionFacts[], signal: AbortSignal): Promise<void>;
  forget(id: string, signal: AbortSignal): Promise<void>;
  read(id: string, signal: AbortSignal): Promise<SessionFacts | undefined>;
}

export function sessionFactsSource(service: DiscoveredService): string {
  return JSON.stringify([service.endpoint.url, service.pid, service.version]);
}

function scalarRecord(row: SessionFacts): SessionFacts {
  return {
    id: row.id,
    location: { directory: row.location.directory },
    projectID: row.projectID,
    title: row.title,
    metadata: row.metadata?.["otk.task-create"] === undefined
      ? undefined
      : { "otk.task-create": row.metadata["otk.task-create"] },
    agent: row.agent,
    parentID: row.parentID,
    time: row.time,
    outcome: row.outcome,
    activity: row.activity,
    terminal: row.terminal,
    terminalError: row.terminalError,
    runID: row.runID,
    legacyAcknowledgement: row.legacyAcknowledgement,
    subpath: row.subpath,
  };
}

/** Reader-owned scalar evidence. A miss calls for native acquisition, not deletion. */
export function hydratedFacts(
  storage: Storage | undefined,
  source: string,
): HydratedFacts {
  function key(id: string): string {
    return `native-session/${id}`;
  }
  return {
    async remember(
      rows: readonly SessionFacts[],
      signal: AbortSignal,
    ): Promise<void> {
      if (!storage || !rows.length) return;
      await storage.batch({
        writes: rows.map(function record(row) {
          return {
            kind: "put" as const,
            key: key(ids.encode(row.id)),
            value: { source, row: scalarRecord(row) },
          };
        }),
      }, { signal });
    },
    async forget(id: string, signal: AbortSignal): Promise<void> {
      await storage?.delete({ key: key(id) }, { signal });
    },
    async read(
      id: string,
      signal: AbortSignal,
    ): Promise<SessionFacts | undefined> {
      if (!storage) return;
      const { value } = await storage.get({ key: key(id) }, { signal });
      const record = value as
        | { source?: string; row?: SessionFacts }
        | undefined;
      if (
        record?.source !== source || record.row?.id !== ids.decode(id) ||
        typeof record.row.location?.directory !== "string" || !record.row.time
      ) return;
      return record.row;
    },
  };
}
