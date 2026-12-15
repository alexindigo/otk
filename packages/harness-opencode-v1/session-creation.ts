// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ContractFailure,
  ModelFact,
  SessionsCreateCapability,
} from "@otk/contract";
import {
  type Client,
  NativeRequestFailure,
  type NativeRequestOptions,
} from "./client.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { mapSession } from "./map.ts";
import { sessionReadFact } from "./report-facts.ts";
import { nativeSessionModel } from "./selection.ts";
import type { Session } from "./types.ts";

/** A witness does not borrow the session list's cache or publish to the index. */
export async function markedSessions(
  client: Client,
  directory: string,
  key: string,
  signal?: AbortSignal,
  roots = false,
): Promise<Session[]> {
  const rows = await client.json<Session[]>("/experimental/session", {
    lane: "interactive",
    query: { directory, roots: roots ? "true" : undefined, limit: 20 },
    signal,
  });
  signal?.throwIfAborted();
  return rows.filter(function matches(row) {
    return row.directory === directory && (!roots || !row.parentID) &&
      row.metadata?.["otk.task-create"] === key;
  });
}

/** Install the witness in the same native write that creates the session. */
export function createNativeSession(
  client: Client,
  input: {
    directory: string;
    title?: string;
    parentID?: string;
    marker?: string;
    model?: ModelFact;
  },
  signal?: AbortSignal,
  operation?: NativeRequestOptions["operation"],
): Promise<Session> {
  const body = {
    title: input.title,
    parentID: input.parentID === undefined
      ? undefined
      : ids.decode(input.parentID),
    model: nativeSessionModel(input.model),
    metadata: input.marker === undefined
      ? undefined
      : { "otk.task-create": input.marker },
  };
  return client.json<Session>("/session", {
    lane: "interactive",
    method: "POST",
    query: { directory: input.directory },
    signal,
    operation,
    body,
  });
}

export function sessionCreation(client: Client): SessionsCreateCapability {
  return {
    idempotency: "witness",
    async find({ workspace, idempotencyKey }, { signal }) {
      if (workspace?.kind !== "directory" || !workspace.path) return {};
      const matches = await markedSessions(
        client,
        workspace.path,
        idempotencyKey,
        signal,
      );
      return matches.length === 1
        ? { session: sessionReadFact(mapSession(matches[0])) }
        : {};
    },
    async create({ workspace, title, parentID, model, idempotencyKey }, call) {
      const { signal, operation } = call;
      if (workspace.kind !== "directory" || !workspace.path) {
        throw {
          outcome: "rejected",
          code: "params",
          text: "A session directory is required.",
        } satisfies ContractFailure;
      }
      const directory = workspace.path;
      const lookup = markedSessions(client, directory, idempotencyKey, signal);
      const matches = await (operation?.wait({ until: lookup }) ?? lookup);
      if (matches.length === 1) {
        return { session: sessionReadFact(mapSession(matches[0])) };
      }
      if (matches.length > 1) {
        throw {
          outcome: "unknown",
          code: "identity-contradiction",
          text: "More than one native session has this creation marker.",
        } satisfies ContractFailure;
      }
      try {
        const made = createNativeSession(
          client,
          {
            directory,
            title,
            parentID,
            marker: idempotencyKey,
            model,
          },
          signal,
          operation && {
            signal,
            beforeEffect: function beforeEffect() {
              return operation.beforeEffect();
            },
            wait: function wait<T>(until: Promise<T>) {
              return operation.wait({ until });
            },
          },
        );
        return {
          session: sessionReadFact(mapSession(await made)),
        };
      } catch (error) {
        if (error instanceof NativeRequestFailure) {
          throw {
            outcome: error.outcome,
            code: error.code,
            text: error.facts?.reason ??
              "The native session could not be created.",
          } satisfies ContractFailure;
        }
        throw error;
      }
    },
  };
}
