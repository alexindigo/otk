// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore } from "@otk/harness";
import type { ContentSession } from "@otk/protocol";
import type { ContractFailure, SessionID, SessionReads } from "@otk/contract";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { Session } from "./types.ts";
import { mapSession } from "./map.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { createNativeSession, markedSessions } from "./session-creation.ts";
import type { Transcript } from "./transcript.ts";
import { sessionFact, sessionReadFact } from "./report-facts.ts";

async function nativeChildren(
  client: Client,
  directory: Directory,
  id: string,
  signal?: AbortSignal,
): Promise<ContentSession[]> {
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
  lists: HarnessCore["listSessions"],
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
    async get({ id }, { signal }) {
      return { session: sessionReadFact(await transcript.session(id, signal)) };
    },
    async children({ id }, { signal }) {
      return {
        items: (await nativeChildren(client, directory, id, signal)).map(
          sessionReadFact,
        ),
      };
    },
    async list(
      { workspace, parentID, rootsOnly, query, cursor, limit },
      { signal },
    ) {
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
      const { items, older, generation } = await lists({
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
    },
  };
}

export function sessions(
  client: Client,
  directory: Directory,
  lifecycle: Pick<
    HarnessCore,
    "kind" | "version" | "start" | "stop" | "subscriptions" | "resumeTranscript"
  >,
  transcript: Transcript,
  lists: HarnessCore["listSessions"],
): HarnessCore {
  return {
    get kind() {
      return lifecycle.kind;
    },
    get version() {
      return lifecycle.version;
    },
    start: (sink) => lifecycle.start(sink),
    stop: () => lifecycle.stop(),
    subscriptions: (id, count, resumed) => {
      ids.decode(id);
      lifecycle.subscriptions(id, count, resumed);
    },
    resumeTranscript: lifecycle.resumeTranscript,
    identities: (ids, signal) => directory.validate(ids, signal),
    async findTaskCreateMarker(directory, marker, signal) {
      const matches = await markedSessions(
        client,
        directory,
        marker,
        signal,
        true,
      );
      return matches.length === 1 ? ids.encode(matches[0].id) : undefined;
    },
    getSession: (id, signal) => transcript.session(id, signal),
    listSessions: lists,
    listMessages: (id, opts, signal) =>
      transcript.page(id, opts.before, signal, opts.publish),
    retainArchiveWitness: (id, messageIDs) =>
      transcript.retainArchiveWitness(id, messageIDs),
    snapshotMessages: (id, opts, signal) =>
      transcript.snapshot(id, opts.before, signal, opts.scope),
    listChildren: (id, signal) => nativeChildren(client, directory, id, signal),
    async createSession(input, operation): Promise<ContentSession> {
      const { directory, title, parentID, correlation } = input;
      return mapSession(
        await createNativeSession(
          client,
          {
            directory,
            title,
            parentID,
            marker: correlation?.kind === "marker"
              ? correlation.key
              : undefined,
          },
          undefined,
          operation,
        ),
      );
    },
  };
}
