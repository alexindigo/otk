// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CreateReader,
  HistoryAttachmentsInput,
  HistoryAttachmentsResult,
  HistoryListInput,
  HistoryListResult,
  ImagesAttachmentInput,
  ImagesAttachmentResult,
  ImagesListInput,
  ImagesListResult,
  MessagesGetInput,
  MessagesGetResult,
  PromptPartFact,
  ReaderReadInput,
  ReaderReportInput,
  SessionFact,
  SessionID,
  SessionIdentitiesInput,
  SessionIdentitiesResult,
  UsageReadInput,
  UsageReadResult,
} from "@otk/contract";
import type {
  DigestSink,
  ProviderReaders,
  ProviderReadKinds,
} from "@otk/harness";
import type {
  PromptPart,
  SessionMetadata,
  TurnUsageSnapshot,
} from "@otk/protocol";
import {
  imageListInput,
  imagePage,
  omitUndefined,
} from "../reports/capability-data.ts";
import { sessionIdentity, usageSnapshot } from "../reports/hosted-reads.ts";
import type { ReaderReadResult } from "./reader-generations.ts";
import type { DirtySession } from "@otk/harness";
import type { ReaderDeliveries } from "./protocol.ts";

export interface NativeReader extends Pick<DigestSink, "detail"> {
  getMessage?(
    input: MessagesGetInput,
    signal: AbortSignal,
  ): Promise<MessagesGetResult>;
  observeDelivery?(dirty: DirtySession): void;
  readerDeliveryScan?(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }>;
  readerInitialScan?(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }>;
  identities?(
    input: SessionIdentitiesInput,
    signal: AbortSignal,
  ): Promise<SessionIdentitiesResult>;
  readerInventory?(
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ ids: string[]; cursor?: string } | undefined>;
  discover(
    signal: AbortSignal,
    limit: number,
    sourceChanged?: () => void,
  ): Promise<{
    entries: SessionMetadata[];
    complete: boolean;
  }>;
  delivered?(
    ids: readonly string[],
  ): {
    id: string;
    delivered: NonNullable<
      NonNullable<SessionMetadata["activity"]>["delivered"]
    >;
  }[];
  readers: ProviderReaders;
  close(): void | Promise<void>;
}

export function readerDeliveryPatch(
  facts: readonly SessionFact[],
): ReaderDeliveries {
  const patches: ReaderDeliveries = Object.create(null);
  for (const { id, activity, workspace } of facts) {
    if (activity?.withdrawn?.includes("delivered")) {
      patches[id] = {
        receipt: null,
        ...(!workspace && { existingOnly: true }),
      };
    } else if (activity?.delivered) {
      patches[id] = { receipt: activity.delivered };
    }
  }
  return patches;
}

const providerReadKinds = [
  "history.list",
  "history.attachments",
  "images.attachment",
  "images.list",
] as const;

export const providerReaderMembers = [
  ...providerReadKinds,
  "usage.get",
] as const;

type ReadKind = (typeof providerReadKinds)[number];
type ReaderGateway = (input: ReaderReadInput) => Promise<unknown>;

export function providerReadMember(kind: keyof ProviderReadKinds): string {
  return kind === "identity.batch" ? "sessions.identities" : kind;
}

export async function readProviderUsage(
  id: string,
  turnID: string,
  read: (input: ReaderReadInput) => Promise<ReaderReadResult>,
  revision: () => number,
): Promise<TurnUsageSnapshot> {
  const input: UsageReadInput = { id: id as SessionID, turnID };
  const result = await read({ member: "usage.get", input });
  if (!result.served) throw new Error("Reader did not serve declared member");
  return usageSnapshot(
    input.id,
    turnID,
    result.value as UsageReadResult,
    revision(),
  );
}

function historyPartFact(part: PromptPart): PromptPartFact {
  if (part.kind !== "file" || part.source !== "path") return part;
  const { range, ...file } = part;
  return {
    ...file,
    ...(range &&
      { range: { start: range.start, end: range.end ?? range.start } }),
  };
}

/** The old transport codecs still chunk the result after the A10 read. */
export async function readProviderMember<K extends keyof ProviderReadKinds>(
  kind: K,
  input: ProviderReadKinds[K]["input"],
  read: ReaderGateway,
  legacy: () => Promise<ProviderReadKinds[K]["result"]>,
): Promise<ProviderReadKinds[K]["result"]> {
  if (kind === "messages.get") {
    // This codec carries the contract result unchanged, with no legacy reader.
    return await read({
      member: kind,
      input,
    }) as ProviderReadKinds[K]["result"];
  }
  if (
    kind !== "identity.batch" && !providerReadKinds.includes(kind as ReadKind)
  ) {
    return await legacy();
  }
  let result: unknown;
  switch (kind) {
    case "identity.batch": {
      const { ids } = input as ProviderReadKinds["identity.batch"]["input"];
      const { items } = await read({
        member: providerReadMember(kind),
        input: { ids: ids as SessionID[] } satisfies SessionIdentitiesInput,
      }) as SessionIdentitiesResult;
      result = items.map(sessionIdentity);
      break;
    }
    case "history.list": {
      const { directory } = input as ProviderReadKinds["history.list"]["input"];
      const value = await read({
        member: kind,
        input: {
          workspace: directory === undefined
            ? undefined
            : { kind: "directory", path: directory },
        } satisfies HistoryListInput,
      }) as HistoryListResult;
      // The two providers' existing history variants have the same fields as
      // the open A10 history facts; the worker still serves their legacy wire.
      result = value.items.map(function historyEntry(entry) {
        return {
          ...entry,
          parts: entry.parts.map(function inclusiveRange(part) {
            if (
              part.kind !== "file" || part.source !== "path" || !part.range ||
              part.range.start !== part.range.end
            ) return part;
            return { ...part, range: { start: part.range.start } };
          }),
        };
      });
      break;
    }
    case "history.attachments": {
      const { refs } =
        input as ProviderReadKinds["history.attachments"]["input"];
      const value = await read({
        member: kind,
        input: {
          refs: refs.map(function ref(item) {
            return { message: item.messageID, part: item.partID };
          }),
        } satisfies HistoryAttachmentsInput,
      }) as HistoryAttachmentsResult;
      result = value.items.map(function attachment({ ref, attachment }) {
        return {
          ref: { messageID: ref.message, partID: ref.part },
          part: { ...attachment, kind: "file", source: "upload" },
        };
      });
      break;
    }
    case "images.attachment": {
      const { sessionID, messageID, partID, maxBytes } =
        input as ProviderReadKinds["images.attachment"]["input"];
      const { attachment } = await read({
        member: kind,
        input: {
          id: sessionID as SessionID,
          ref: { message: messageID, part: partID },
          maxBytes,
        } satisfies ImagesAttachmentInput,
      }) as ImagesAttachmentResult;
      result = attachment
        ? [{
          ref: { messageID, partID },
          part: { ...attachment, kind: "file", source: "upload" },
        }]
        : [];
      break;
    }
    case "images.list": {
      const page = input as ProviderReadKinds["images.list"]["input"];
      result = imagePage(
        page.id,
        await read({
          member: kind,
          input: imageListInput(page),
        }) as ImagesListResult,
      );
      break;
    }
  }
  return result as ProviderReadKinds[K]["result"];
}

export function sessionFact(entry: SessionMetadata): SessionFact {
  const id = entry.id as SessionID;
  const delivered = entry.activity?.delivered;
  return {
    id,
    parentID: entry.parentID as SessionID | undefined,
    title: entry.title,
    workspace: { kind: "directory", path: entry.directory },
    nativeProject: entry.projectID,
    created: entry.timeCreated,
    updated: entry.timeUpdated,
    archived: entry.archived,
    checkoutRoot: entry.checkoutRoot,
    agent: entry.agent,
    retry: entry.retry,
    ...(delivered && {
      activity: {
        session: id,
        state: "idle",
        delivered: { ...delivered, parentID: delivered.parentID as SessionID },
      },
    }),
  };
}

/** Staged compatibility: the provider keeps its native discovery/read logic;
 * A10 owns invocation and raw fact publication, not the legacy transport. */
export function createProviderReader(
  native: NativeReader,
  reconcileRetained = false,
  initialScan = false,
  managedScan = () => initialScan,
): CreateReader {
  return function createReader({ host }) {
    let position = 0;
    let initial = initialScan && !!native.readerInitialScan;
    let inventory = reconcileRetained && native.readerInventory
      ? new Set<SessionID>()
      : undefined;
    let inventoryCursor: string | undefined;
    return {
      async scan({ cursor, budget }, call) {
        if (cursor !== undefined && cursor !== String(position)) {
          throw new Error("Reader cursor was replaced");
        }
        if (initial) {
          try {
            const page = await native.readerInitialScan!(
              budget.items,
              call.signal,
              function sourceChanged() {
                host.sourceChanged({
                  reason: "native terminal source replaced",
                });
              },
            );
            call.signal.throwIfAborted();
            const next = String(++position);
            if (page.report) host.report({ ...page.report, cursor: next });
            initial = !page.done;
            return { cursor: next, done: page.done };
          } catch (error) {
            initial = false;
            throw error;
          }
        }
        if (managedScan() && native.readerDeliveryScan) {
          const page = await native.readerDeliveryScan(
            budget.items,
            call.signal,
            function sourceChanged() {
              host.sourceChanged({ reason: "native delivery source replaced" });
            },
          );
          call.signal.throwIfAborted();
          const next = String(++position);
          if (page.report) host.report({ ...page.report, cursor: next });
          return { cursor: next, done: page.done };
        }
        if (inventory) {
          const page = await native.readerInventory!(
            inventoryCursor,
            budget.items,
            call.signal,
          );
          call.signal.throwIfAborted();
          if (page) {
            for (const id of page.ids) inventory.add(id as SessionID);
            inventoryCursor = page.cursor;
            const next = String(++position);
            if (!page.cursor) {
              host.report({
                cursor: next,
                complete: {
                  scope: { kind: "instance" },
                  ids: [...inventory],
                  authority: "current",
                },
              });
              inventory = undefined;
            }
            // Existing native discovery is a separate, demand-scoped pass.
            return { cursor: next, done: false };
          }
          inventory = undefined;
        }
        const result = await native.discover(
          call.signal,
          budget.items,
          function sourceChanged() {
            host.sourceChanged({ reason: "native source replaced" });
          },
        );
        call.signal.throwIfAborted();
        const deliveries = new Map(
          native.delivered?.(result.entries.map(function id(entry) {
            return entry.id;
          }))
            .map(function delivery(fact) {
              return [fact.id, fact.delivered];
            }),
        );
        const next = String(++position);
        host.report({
          cursor: next,
          sessions: result.entries.map(function discovered(entry) {
            const delivered = deliveries.get(entry.id);
            return sessionFact(
              delivered
                ? { ...entry, activity: { ...entry.activity, delivered } }
                : entry,
            );
          }),
        });
        return { cursor: next, done: result.complete };
      },
      async read({ member, input }, { signal }) {
        switch (member) {
          case "messages.get":
            if (!native.getMessage) break;
            return await native.getMessage(input as MessagesGetInput, signal);
          case "sessions.identities":
            if (!native.identities) break;
            return await native.identities(
              input as SessionIdentitiesInput,
              signal,
            );
          case "usage.get": {
            const { id, turnID } = input as UsageReadInput;
            const { calls, summary, aggregation } = await native.detail(
              id,
              turnID,
              signal,
            );
            return omitUndefined(
              {
                calls: calls.map(
                  function usageFact({ turnID: _turnID, cost, ...fact }) {
                    return { ...fact, cost: cost ?? undefined };
                  },
                ),
                aggregation,
                timing: summary.timing,
              } satisfies UsageReadResult,
            );
          }
          case "history.list": {
            const { workspace } = input as HistoryListInput;
            const listed = await native.readers["history.list"]!({
              directory: workspace?.kind === "directory"
                ? workspace.path
                : undefined,
            }, signal);
            return {
              items: listed.map(function asFact(entry) {
                return { ...entry, parts: entry.parts.map(historyPartFact) };
              }),
            } satisfies HistoryListResult;
          }
          case "history.attachments": {
            const { refs } = input as HistoryAttachmentsInput;
            const items = await native.readers["history.attachments"]!({
              refs: refs.map(function ref({ message, part }) {
                return { messageID: message, partID: part };
              }),
            }, signal);
            return {
              items: items.map(function attachment({ ref, part }) {
                return {
                  ref: { message: ref.messageID, part: ref.partID },
                  attachment: part,
                };
              }),
            } satisfies HistoryAttachmentsResult;
          }
          case "images.attachment": {
            const { id, ref, maxBytes } = input as ImagesAttachmentInput;
            const [item] = await native.readers["images.attachment"]!({
              sessionID: id,
              messageID: ref.message,
              partID: ref.part,
              maxBytes,
            }, signal);
            return { attachment: item?.part } satisfies ImagesAttachmentResult;
          }
          case "images.list": {
            const { id, before, source, filter, limit } =
              input as ImagesListInput;
            if (source !== "attached" && source !== "tool") {
              throw new Error("Unsupported image source");
            }
            const { next, id: _id, items, ...page } = await native
              .readers["images.list"]!({
                id,
                before: before &&
                  [before.sequence, before.message, before.part],
                source: source as "attached" | "tool",
                filter,
                limit,
              }, signal);
            return {
              ...page,
              cursor: next &&
                { sequence: next[0], message: next[1], part: next[2] },
              items: items.map(function image({ messageID, partID, ...item }) {
                return { ...item, message: messageID, part: partID };
              }),
            } satisfies ImagesListResult;
          }
        }
        throw new Error("Unregistered foreground reader member");
      },
      async close() {
        await native.close();
      },
    };
  };
}
