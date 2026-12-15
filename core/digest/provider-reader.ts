// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AttachmentReference,
  CreateReader,
  HistoryAttachmentFact,
  HistoryAttachmentInput,
  HistoryAttachmentResult,
  HistoryAttachmentsInput,
  HistoryAttachmentsResult,
  HistoryEntryInput,
  HistoryEntryResult,
  HistoryListInput,
  HistoryListResult,
  ImagesAttachmentInput,
  ImagesAttachmentResult,
  ImagesListInput,
  ImagesListResult,
  PromptHistoryFact,
  PromptPartFact,
  ReaderReadInput,
  ReaderReportInput,
  SessionFact,
  SessionID,
  SessionIdentitiesInput,
  SessionIdentitiesResult,
  UsageReadInput,
  UsageReadResult,
  WorkspaceFact,
} from "@otk/contract";
import {
  type DigestSink,
  exactHistoryAttachments,
  type HistoryAttachment,
  type ProviderReaders,
  type ProviderReadKinds,
} from "@otk/harness";
import type {
  HistoryAttachmentRef,
  HistoryEntry,
  PromptPart,
  SessionMetadata,
  TurnUsageSnapshot,
} from "@otk/protocol";
import {
  attachmentReference,
  historyEntry,
  imageListInput,
  imagePage,
} from "../reports/capability-data.ts";
import {
  sessionIdentity,
  usageReadFacts,
  usageSnapshot,
} from "../reports/hosted-reads.ts";
import type { ReaderReadResult } from "./reader-generations.ts";
import type { ReaderDeliveries } from "./protocol.ts";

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

export interface NativeReader {
  detail?: DigestSink["detail"];
  readContract?(
    input: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<unknown> | undefined;
  readerInitialScan?(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }>;
  readerDeliveryScan?(
    limit: number,
    signal: AbortSignal,
    sourceChanged: () => void,
  ): Promise<{ report?: ReaderReportInput; done: boolean }>;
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

/** Compatibility defaults for workers without an explicit declaration. */
export const providerReaderMembers = [
  "history.list",
  "history.attachments",
  "images.attachment",
  "images.list",
  "usage.get",
] as const;

type ReaderGateway = (input: ReaderReadInput) => Promise<ReaderReadResult>;

function providerReadMember(kind: keyof ProviderReadKinds): string {
  switch (kind) {
    case "identity.batch":
      return "sessions.identities";
    case "history.entries":
      return "history.entry";
    default:
      return kind;
  }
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
  if (!range) return file;
  const { start, end } = range;
  return end === undefined
    ? { ...file, from: start }
    : { ...file, range: { start, end } };
}

export function historyEntryFact(entry: HistoryEntry): PromptHistoryFact {
  return { ...entry, parts: entry.parts.map(historyPartFact) };
}

export function historyDirectory(
  workspace?: WorkspaceFact,
): string | undefined {
  return workspace?.kind === "directory" ? workspace.path : undefined;
}

export function historyAttachmentRef(
  { message, part }: AttachmentReference,
): HistoryAttachmentRef {
  return { messageID: message, partID: part };
}

export function historyAttachmentFact(
  { ref, part: { name, mime, dataBase64 } }: HistoryAttachment,
): HistoryAttachmentFact {
  return {
    ref: attachmentReference(ref),
    attachment: { name, mime, dataBase64 },
  };
}

/** The old transport codecs still chunk the result after the A10 read. */
export async function readProviderMember<K extends keyof ProviderReadKinds>(
  kind: K,
  input: ProviderReadKinds[K]["input"],
  readerMembers: ReadonlySet<string>,
  gateway: ReaderGateway,
  legacy: () => Promise<ProviderReadKinds[K]["result"]>,
): Promise<ProviderReadKinds[K]["result"]> {
  const member = providerReadMember(kind);
  if (!readerMembers.has(member)) return await legacy();

  async function read(input: unknown): Promise<unknown> {
    const result = await gateway({ member, input });
    if (!result.served) throw new Error("Reader did not serve declared member");
    return result.value;
  }

  let result: unknown;
  switch (kind) {
    case "identity.batch": {
      const { ids } = input as ProviderReadKinds["identity.batch"]["input"];
      const value = await read(
        {
          ids: ids as SessionID[],
        } satisfies SessionIdentitiesInput,
      ) as SessionIdentitiesResult;
      result = value.items.map(sessionIdentity);
      break;
    }
    case "history.entries": {
      const { keys } = input as ProviderReadKinds["history.entries"]["input"];
      if (keys.length !== 1) return await legacy();
      const [{ sessionID, messageID }] = keys;
      const { entry } = await read(
        {
          id: sessionID as SessionID,
          message: messageID,
        } satisfies HistoryEntryInput,
      ) as HistoryEntryResult;
      result = entry ? [historyEntry(entry)] : [];
      break;
    }
    case "history.list": {
      const { directory } = input as ProviderReadKinds["history.list"]["input"];
      const value = await read(
        {
          workspace: directory === undefined
            ? undefined
            : { kind: "directory", path: directory },
        } satisfies HistoryListInput,
      ) as HistoryListResult;
      result = value.items.map(historyEntry);
      break;
    }
    case "history.attachments": {
      const { refs } =
        input as ProviderReadKinds["history.attachments"]["input"];
      const value = await read(
        {
          refs: refs.map(function ref(item) {
            return { message: item.messageID, part: item.partID };
          }),
        } satisfies HistoryAttachmentsInput,
      ) as HistoryAttachmentsResult;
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
      const { attachment } = await read(
        {
          id: sessionID as SessionID,
          ref: { message: messageID, part: partID },
          maxBytes,
        } satisfies ImagesAttachmentInput,
      ) as ImagesAttachmentResult;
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
        await read(imageListInput(page)) as ImagesListResult,
      );
      break;
    }
    default:
      return await legacy();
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
        const compatible = native.readerDeliveryScan
          ? []
          : native.delivered?.(result.entries.map(function id(entry) {
            return entry.id;
          })) ?? [];
        const deliveries = new Map(compatible.map(function delivery(fact) {
          return [fact.id, fact.delivered];
        }));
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
      async read(request, { signal }) {
        const ownRead = native.readContract?.(request, signal);
        if (ownRead) return await ownRead;
        const { member, input } = request;
        switch (member) {
          case "sessions.identities": {
            const { ids } = input as SessionIdentitiesInput;
            const identities = native.readers["identity.batch"];
            if (!identities) break;
            const rows = await identities({ ids: [...ids] }, signal);
            return {
              items: rows.map(function identity({ id, directory, parentID }) {
                return {
                  id: id as SessionID,
                  workspace: { kind: "directory", path: directory },
                  ...(parentID && { parentID: parentID as SessionID }),
                };
              }),
            } satisfies SessionIdentitiesResult;
          }
          case "usage.get": {
            if (!native.detail) break;
            const { id, turnID } = input as UsageReadInput;
            return usageReadFacts(await native.detail(id, turnID, signal));
          }
          case "history.entry": {
            const { id, message } = input as HistoryEntryInput;
            const [entry] = await native.readers["history.entries"]!({
              keys: [{ sessionID: id, messageID: message }],
            }, signal);
            const value: HistoryEntryResult = entry
              ? { entry: historyEntryFact(entry) }
              : {};
            return value;
          }
          case "history.list": {
            const { workspace } = input as HistoryListInput;
            const listed = await native.readers["history.list"]!({
              directory: historyDirectory(workspace),
            }, signal);
            return {
              items: listed.map(historyEntryFact),
            } satisfies HistoryListResult;
          }
          case "history.attachment": {
            const { ref } = input as HistoryAttachmentInput;
            const refs = [historyAttachmentRef(ref)];
            const items = await native.readers["history.attachments"]!({
              refs,
            }, signal);
            const [item] = exactHistoryAttachments(refs, items);
            return {
              attachment: historyAttachmentFact(item).attachment,
            } satisfies HistoryAttachmentResult;
          }
          case "history.attachments": {
            const { refs } = input as HistoryAttachmentsInput;
            const items = await native.readers["history.attachments"]!({
              refs: refs.map(historyAttachmentRef),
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
