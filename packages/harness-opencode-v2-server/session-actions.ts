// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeSessionView } from "./session-view.ts";
import { ascendingID } from "./native-identity.ts";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import type { SelectionFact } from "@otk/contract";
import {
  type ActionOperation,
  refuse,
  type V2Client,
  V2HttpFailure,
} from "./client.ts";
import {
  Messages,
  type NativeMessage,
  type NativeSession,
  SCAN_ROWS,
} from "./messages.ts";
import { mapSession, millis } from "./map.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { readSessionActivity } from "./recency.ts";
import { readNativeFileMention } from "./native-file-mention.ts";
import {
  applySelection,
  deliberateSelection,
  type SelectionInput,
} from "./selection.ts";

/** Selection checkpoints contain metadata only, never command or prompt bodies. */
export async function selectAction(
  client: V2Client,
  raw: NativeSession,
  input: SelectionInput,
  operation?: ActionOperation,
): Promise<void> {
  const request = deliberateSelection(input);
  await applySelection(client, raw, request, operation, async (raw) => {
    await operation?.checkpoint("session-selection", {
      kind: "session-selection",
      value: {
        sessionID: ids.encode(raw.id),
        ...(raw.agent ? { agent: raw.agent } : {}),
        ...(raw.model
          ? {
            model: { provider: raw.model.providerID, model: raw.model.id },
            ...(raw.model.variant ? { variant: raw.model.variant } : {}),
          }
          : {}),
      },
    });
  });
}

type Revert = NonNullable<NativeSessionView["revert"]>;
type RevertPrompt = NonNullable<Revert["prompt"]>;
/** A V2 stage previews only literal text and native history-file references. */
type NativeRevert = Omit<Revert, "prompt"> & {
  prompt?: Omit<RevertPrompt, "parts"> & {
    parts: Extract<
      RevertPrompt["parts"][number],
      { kind: "text" } | { kind: "file"; source: "history" }
    >[];
  };
};

const revertRecords = new WeakMap<
  V2Client,
  Map<string, {
    boundaryID: string;
    record: Promise<NativeRevert>;
  }>
>();

/** A native stage owns its identity set across replacement page baselines. */
export async function revertSession(
  client: V2Client,
  raw: NativeSession,
  signal?: AbortSignal,
): Promise<Omit<NativeSessionView, "revert"> & { revert?: NativeRevert }> {
  const { revert, ...mapped } = mapSession(raw);
  let records = revertRecords.get(client);
  if (!records) revertRecords.set(client, records = new Map());
  if (!raw.revert || !revert) {
    records.delete(raw.id);
    return mapped;
  }
  const boundaryID = raw.revert.messageID;
  const previous = records.get(raw.id);
  if (previous?.boundaryID === boundaryID) {
    return {
      ...mapped,
      revert: { ...await previous.record, files: revert.files },
    };
  }
  const record = resolveRevert(
    client,
    mapped.id,
    revert.files,
    boundaryID,
    signal,
  );
  records.set(raw.id, { boundaryID, record });
  try {
    return { ...mapped, revert: await record };
  } catch (error) {
    if (records.get(raw.id)?.record === record) records.delete(raw.id);
    throw error;
  }
}
async function resolveRevert(
  client: V2Client,
  id: string,
  files: Revert["files"],
  boundaryID: string,
  signal?: AbortSignal,
): Promise<NativeRevert> {
  const messages = new Messages(() => client);
  let cursor: string | undefined, foundBoundary = false;
  const messageIDs: string[] = [];
  let boundary: Extract<NativeMessage, { type: "user" }> | undefined;
  do {
    const page = await messages.page(id, SCAN_ROWS, cursor, signal);
    let found = false;
    for (const message of [...page.items].reverse()) {
      messageIDs.unshift(message.id);
      if (message.id === boundaryID) {
        foundBoundary = true;
        found = true;
        if (message.type === "user") boundary = message;
        break;
      }
    }
    if (found) break;
    cursor = page.next;
  } while (cursor);
  if (!foundBoundary) {
    throw new OperationFailure(
      "unavailable",
      "native.unavailable",
      undefined,
      { reason: "The revert boundary changed while preparing the preview." },
    );
  }
  const revert = { boundaryID, messageIDs, files };
  let prompt: NativeRevert["prompt"];
  if (boundary) {
    prompt = {
      input: boundary.text,
      mode: "normal",
      time: millis(boundary.time.created),
      parts: [
        { kind: "text", text: boundary.text },
        ...(boundary.files ?? []).map(function revertFile(f, index) {
          const mention = readNativeFileMention(f);
          return {
            kind: "file" as const,
            source: "history" as const,
            name: f.name ?? "file",
            mime: f.mime,
            size: Math.floor(f.data.length * 3 / 4) -
              (f.data.endsWith("==") ? 2 : f.data.endsWith("=") ? 1 : 0),
            messageID: boundary!.id,
            partID: `file:${index}`,
            ...(mention ? { mention } : {}),
          };
        }),
      ],
    };
  }
  return { ...revert, ...(prompt ? { prompt } : {}) };
}

/** True only for a typed, definitively-not-applied HTTP 409 SessionBusyError. */
export function isNativeBusy409(cause: unknown): boolean {
  return cause instanceof OperationFailure &&
    cause.outcome === "rejected" &&
    cause.code === "session.busy" &&
    cause.cause instanceof V2HttpFailure &&
    cause.cause.status === 409 &&
    cause.cause._tag === "SessionBusyError";
}

/** Build the V2 `session.create` payload for an empty-history fork, preserving
 * the source's parent session when it is a child (XOR with `location`). */
export function emptyForkCreateInput(
  raw: Pick<NativeSession, "location" | "parentID" | "title">,
) {
  return {
    ...(raw.parentID === undefined
      ? { location: raw.location }
      : { parentID: raw.parentID }),
    title: raw.title,
  };
}

export function sessionActions(ports: {
  client(): V2Client;
  observed(raw: NativeSession): void;
  removed(id: string, operation?: ActionOperation): Promise<void>;
}) {
  const ordered = <T>(
    id: string,
    operation: ActionOperation | undefined,
    run: (client: V2Client) => Promise<T>,
  ) => {
    const client = ports.client();
    return client.sequence(ids.decode(id), () => run(client), operation);
  };
  const get = (client: V2Client, id: string, operation?: ActionOperation) =>
    waitForRead(
      operation,
      readSessionActivity(
        client,
        ids.decode(id),
        operation?.signal,
        "interactive",
      ),
    );
  const result = async (
    client: V2Client,
    id: string,
    operation?: ActionOperation,
  ) => {
    const raw = await get(client, id, operation);
    ports.observed(raw);
    return await waitForRead(
      operation,
      revertSession(client, raw, operation?.signal),
    );
  };
  const settleRestore = async (
    client: V2Client,
    id: string,
    after: number,
    operation?: ActionOperation,
  ) => {
    await client.settled(ids.decode(id), operation);
    const settled = await get(client, id, operation);
    if (
      settled.revert || millis(settled.time.idle) < millis(settled.time.busy) ||
      millis(settled.time.idle) < after
    ) {
      throw new OperationFailure(
        "unknown",
        "native.unknown",
        new Error("Restore execution has not settled"),
      );
    }
    ports.observed(settled);
    revertRecords.get(client)?.delete(ids.decode(id));
    return mapSession(settled);
  };
  const runBoundaryUntilIdle = async <T>(
    id: string,
    operation: ActionOperation | undefined,
    attempt: (client: V2Client) => Promise<T>,
  ): Promise<T> => {
    const sessionID = ids.decode(id);
    for (;;) {
      operation?.signal.throwIfAborted();
      const client = ports.client();
      try {
        return await client.sequence(
          sessionID,
          () => attempt(client),
          operation,
        );
      } catch (cause) {
        if (!isNativeBusy409(cause)) throw cause;
        const waiting = client.waitBoundaryIdle(sessionID, operation?.signal);
        await (operation?.wait ? operation.wait(waiting) : waiting);
      }
    }
  };
  const stage = (files: boolean) => ({
    async revert(id: string, messageID: string, operation?: ActionOperation) {
      return await runBoundaryUntilIdle(id, operation, async (client) => {
        await client.effect((api) =>
          api.session.revert.stage({
            sessionID: ids.decode(id),
            messageID,
            files,
          }), operation);
        return await result(client, id, operation);
      });
    },
  });
  return {
    revert: stage(false),
    revertCode: stage(true),
    restore: {
      settle: (id: string, after: number, operation?: ActionOperation) =>
        ordered(
          id,
          operation,
          (client) => settleRestore(client, id, after, operation),
        ),
      async restore(id: string, operation?: ActionOperation) {
        return await runBoundaryUntilIdle(id, operation, async (client) => {
          const raw = await get(client, id, operation);
          if (!raw.revert) {
            ports.observed(raw);
            return mapSession(raw);
          }
          // Capture the clear-owned execution watermark BEFORE dispatch. Native clear
          // wakes even an empty execution; only wait + fresh terminal clocks settle it.
          const watermark = Math.max(
            millis(raw.time.busy),
            millis(raw.time.idle),
          );
          await operation?.checkpoint("session-boundary-intent", {
            kind: "session-boundary-intent",
            value: {
              sessionID: id,
              messageID: null,
              mode: "restore",
              after: watermark,
            },
          });
          await client.effect(
            (api) => api.session.revert.clear({ sessionID: raw.id }),
            operation,
          );
          return await settleRestore(client, id, watermark, operation);
        });
      },
    },
    shell: {
      async shell(
        input: { sessionID: string; messageID?: string; command: string },
        operation?: ActionOperation,
      ) {
        return await ordered(input.sessionID, operation, async (client) => {
          const sessionID = ids.decode(input.sessionID),
            messageID = input.messageID ?? ascendingID("msg");
          await client.effect(
            (api) =>
              api.session.shell({
                sessionID,
                id: messageID,
                command: input.command,
              }),
            operation,
          );
          // Native shell joins its own shell lifetime before replying. It is not
          // a session execution, so execution.wait cannot certify this effect.
          return { messageID, state: "started" as const };
        });
      },
    },
    sessionArchive: {
      async archive(
        id: string,
        archived: boolean,
        operation?: ActionOperation,
      ) {
        return await ordered(id, operation, async (client) => {
          await client.effect(
            (api) =>
              api.session.update({ sessionID: ids.decode(id), archived }),
            operation,
          );
          return await result(client, id, operation);
        });
      },
    },
    sessionActions: {
      async rename(id: string, title: string, operation?: ActionOperation) {
        return await ordered(id, operation, async (client) => {
          await client.effect(
            (api) => api.session.update({ sessionID: ids.decode(id), title }),
            operation,
          );
          return await result(client, id, operation);
        });
      },
      remove: (id: string, operation?: ActionOperation) =>
        ordered(id, operation, () => ports.removed(id, operation)),
      async compact(
        id: string,
        _model: NonNullable<SelectionFact["model"]>,
        operation?: ActionOperation,
      ) {
        return await ordered(id, operation, async (client) => {
          // Native compaction keeps the applied model and variant. A model
          // argument would be a selection change the user never made (2.62).
          const raw = await get(client, id, operation);
          await client.effect(
            (api) => api.session.compact({ sessionID: raw.id }),
            operation,
          );
          if (operation) await client.settled(raw.id, operation);
        });
      },
      async fork(id: string, through?: string, operation?: ActionOperation) {
        return await ordered(id, operation, async (client) => {
          const raw = await get(client, id, operation),
            reader = new Messages(() => client);
          let cursor: string | undefined,
            newer: string | undefined,
            next: string | undefined,
            nextRank = -1,
            cutoffRank = -1,
            rank = 0,
            found = through === undefined,
            older = false;
          do {
            const page = await waitForRead(
              operation,
              reader.page(id, SCAN_ROWS, cursor, operation?.signal),
            );
            for (const message of [...page.items].reverse()) {
              if (message.id === through) {
                found = true;
                next = newer;
                nextRank = rank - 1;
              }
              if (message.id === raw.revert?.messageID) cutoffRank = rank;
              // Once both scalar boundaries are known, one older message proves
              // a nonempty prefix. No history-sized body or identity array lives.
              if (
                found && (!raw.revert || cutoffRank >= 0) &&
                rank > Math.max(nextRank, cutoffRank)
              ) older = true;
              newer = message.id;
              rank++;
            }
            cursor = page.next;
          } while (cursor && !older);
          if (!found || raw.revert && cutoffRank < 0) {
            refuse("message", "That message is no longer available.");
          }
          const boundary = cutoffRank >= nextRank && raw.revert
            ? raw.revert.messageID
            : next;
          // Native rejects empty-history forks. Prove emptiness before dispatch;
          // never retry an uncertain native fork as a create.
          const empty = rank === 0 || !older;
          const fork = await client.effect(
            (api) =>
              empty
                ? api.session.create(emptyForkCreateInput(raw))
                : api.session.fork({
                  sessionID: raw.id,
                  ...(boundary ? { before: boundary } : {}),
                }),
            operation,
          );
          ports.observed(fork);
          return mapSession(fork);
        });
      },
    },
  };
}

function waitForRead<T>(
  operation: ActionOperation | undefined,
  result: Promise<T>,
): Promise<T> {
  return operation?.wait ? operation.wait(result) : result;
}
