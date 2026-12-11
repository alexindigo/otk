// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessCore } from "@otk/harness";
import type { ContentSession } from "@otk/protocol";
import type { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { Session } from "./types.ts";
import { mapSession } from "./map.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { Transcript } from "./transcript.ts";

export function sessions(
  client: Client,
  directory: Directory,
  lifecycle: Pick<
    HarnessCore,
    "kind" | "version" | "start" | "stop" | "subscriptions" | "resumeTranscript"
  >,
  transcript: Transcript,
  lists: HarnessCore["listSessions"],
  destination: (id: string, signal?: AbortSignal) => Promise<ContentSession>,
  metadata: Pick<HarnessCore, "metadataCoverage" | "listSessionMetadata">,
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
    completeIdentityLookup: true,
    identities: (ids, signal, priority, purpose) =>
      directory.validate(ids, signal, priority, purpose),
    async findTaskCreateMarker(directory, marker, signal) {
      // A receipt witness is not a UI page: do not borrow its cache, cursor
      // generation, or index publication. Only this exact root may match.
      const rows = await client.json<Session[]>("/experimental/session", {
        lane: "interactive",
        query: { directory, roots: "true", limit: 20 },
        signal,
      });
      const matches = rows.filter((row) =>
        row.directory === directory && !row.parentID &&
        row.metadata?.["otk.task-create"] === marker
      );
      return matches.length === 1 ? ids.encode(matches[0].id) : undefined;
    },
    getSession: (id, signal, purpose) =>
      purpose === "destination"
        ? destination(id, signal)
        : transcript.session(id, signal),
    listSessions: lists,
    ...metadata,
    listMessages: (id, opts, signal) =>
      transcript.page(
        id,
        opts.before,
        signal,
        opts.publish,
        opts.foreground,
        opts.recentHead,
      ),
    snapshotMessages: (id, opts, signal) =>
      transcript.snapshot(id, opts.before, signal, opts.scope),
    async listChildren(id, signal): Promise<ContentSession[]> {
      const raw = await client.json<Session[]>(
        `/session/${encodeURIComponent(ids.decode(id))}/children`,
        {
          lane: "interactive",
          query: { directory: directory.cached(id) },
          signal,
        },
      );
      return raw.map(mapSession).sort((a, b) => a.id.localeCompare(b.id));
    },
    async createSession(input, operation): Promise<ContentSession> {
      const { directory, parentID, correlation, ...rest } = input;
      const body = {
        ...rest,
        ...(correlation?.kind === "marker"
          ? { metadata: { "otk.task-create": correlation.key } }
          : {}),
        ...(parentID === undefined ? {} : { parentID: ids.decode(parentID) }),
      };
      return mapSession(
        await client.json<Session>("/session", {
          lane: "interactive",
          method: "POST",
          ...(operation
            ? { classification: "effect" as const, operation }
            : {}),
          query: { directory },
          body,
        }),
      );
    },
  };
}
