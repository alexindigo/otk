// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeSessionRead } from "./session-metadata.ts";
import type { SessionListInput, SessionListResult } from "./session-lists.ts";
import type {
  ContractFailure,
  SessionFact,
  SessionID,
  SessionReads,
  SessionsListInput,
  SessionsListResult,
} from "@otk/contract";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { Session } from "./types.ts";
import { mapSession } from "./map.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { Transcript } from "./transcript.ts";
import { sessionFact, sessionReadFact } from "./report-facts.ts";

export type SessionListReader = (
  input: SessionListInput,
  signal: AbortSignal,
) => Promise<SessionListResult>;

export async function readSessionListFacts(
  { workspace, parentID, rootsOnly, query, cursor, limit }: SessionsListInput,
  signal: AbortSignal,
  read: SessionListReader,
): Promise<SessionsListResult> {
  if (
    workspace?.kind !== "directory" || workspace.path === undefined ||
    (rootsOnly && parentID !== undefined)
  ) {
    throw {
      outcome: "rejected",
      code: "params",
      text: "A directory and a single session-list scope are required.",
    } satisfies ContractFailure;
  }
  const { items, older, generation } = await read({
    directory: workspace.path,
    parentID: rootsOnly ? null : parentID,
    query,
    before: cursor,
    limit,
  }, signal);
  return {
    items: items.map(sessionFact),
    cursor: older ?? undefined,
    sourceGeneration: generation,
  };
}

async function nativeChildren(
  client: Client,
  directory: Directory,
  id: string,
  signal?: AbortSignal,
): Promise<NativeSessionRead[]> {
  const raw = await client.json<Session[]>(
    `/session/${encodeURIComponent(ids.decode(id))}/children`,
    { lane: "interactive", query: { directory: directory.cached(id) }, signal },
  );
  return raw.map(mapSession).sort(function byID(a, b) {
    return a.id.localeCompare(b.id);
  });
}

/** The native session metadata and paging sources outlive the legacy host. */
export function sessionReads(
  client: Client,
  directory: Directory,
  transcript: Pick<Transcript, "session">,
  lists: SessionListReader,
  hydrateSession?: (id: SessionID, signal: AbortSignal) => Promise<SessionFact>,
): SessionReads {
  return {
    async identities({ ids: wanted }, { signal }) {
      const rows = await directory.validate(wanted, signal);
      return {
        items: rows.map(function identity(row) {
          return {
            id: row.id as SessionID,
            parentID: row.parentID as SessionID | undefined,
            workspace: { kind: "directory", path: row.directory },
          };
        }),
      };
    },
    async get({ id, purpose }, { signal }) {
      if (purpose === "hydrate" && hydrateSession) {
        return { session: await hydrateSession(id, signal) };
      }
      return { session: sessionReadFact(await transcript.session(id, signal)) };
    },
    async children({ id }, { signal }) {
      return {
        items: (await nativeChildren(client, directory, id, signal)).map(
          sessionReadFact,
        ),
      };
    },
    list(input, { signal }) {
      return readSessionListFacts(input, signal, lists);
    },
  };
}
