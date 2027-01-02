// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError, TranscriptReadRace } from "@otk/harness";
import type { RpcRegistry } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import {
  isDiscoveredRoot,
  isSessionID,
  type LoadCoverage,
  MAX_MESSAGE_CURSOR_LENGTH,
  MAX_SESSION_LIST_SIZE,
  type Message,
  MESSAGE_PAGE_SIZE,
  MESSAGE_WINDOW_SIZE,
  messageBodyDigests,
  type MessagePage,
  type Part,
  SESSION_LIST_SIZE,
  type SessionListInput,
  type SessionListPage,
  type SessionMetadata,
  supersededTranscript,
} from "@otk/protocol";
import { projectPath } from "./project-scan.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import {
  admitCreated,
  createdReceipt,
  requireSessionSource,
} from "./session-receipts.ts";
import type { ContentSession } from "@otk/protocol";
import type { StoreWrite } from "@otk/store";
import type { RpcContext } from "../ws/registry.ts";
import type { SessionHierarchy } from "../index/session-hierarchy.ts";
import { pinTarget, receiptTarget } from "./placed-target.ts";
import type { HeldTranscriptWindow } from "./held-transcripts.ts";
import { rawHeldPage } from "../held-transcript-input.ts";
import { sessionMissing } from "../index/session-reads.ts";
import type { HelperStartLabels } from "./helper-start-labels.ts";
import {
  CollapsedPartCache,
  deliverBodies,
  type DeliverBodiesOptions,
} from "./message-bodies.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "session-missing-acknowledged": boolean;
  }
}

const missingAcknowledgedReceipt = metadataReceipt(
  "session-missing-acknowledged",
  (value) => {
    if (typeof value !== "boolean") {
      throw new TypeError("Invalid acknowledgement receipt");
    }
    return value;
  },
);

const MAX_FALLBACK_PART_PAGES = 200;

/** Walk newest-to-older `listMessages` pages to locate one message part when a
 * harness does not implement `snapshotMessages`. Guards against cursor cycles
 * and bounds the walk so a broken or huge backend cannot loop forever. */
export async function findPartAcrossMessagePages(
  readPage: (before?: string) => Promise<MessagePage>,
  messageID: string,
  partID: string,
  options?: {
    maxPages?: number;
    onPage?: () => void;
  },
): Promise<{ message: Message; part: Part } | undefined> {
  const maxPages = options?.maxPages ?? MAX_FALLBACK_PART_PAGES;
  const seenCursors = new Set<string>();
  let before: string | undefined;
  for (let walked = 0; walked < maxPages; walked++) {
    const page = await readPage(before);
    options?.onPage?.();
    const message = page.items.find((row) => row.id === messageID);
    if (message) {
      const part = message.parts.find((item) => item.id === partID);
      return part ? { message, part } : undefined;
    }
    const next = page.older;
    if (!next || seenCursors.has(next)) return undefined;
    seenCursors.add(next);
    before = next;
  }
  return undefined;
}

export function register(
  rpc: RpcRegistry,
  _harness: Harness,
  created?: (directory: string, tx?: StoreWrite) => void,
  publishrows = SESSION_LIST_SIZE,
  hierarchy?: SessionHierarchy,
  admitDiscovered?: (roots: readonly SessionMetadata[]) => void,
  held?: HeldTranscriptWindow,
  helperStartLabels?: HelperStartLabels,
  collapsedParts: CollapsedPartCache = new CollapsedPartCache(),
  originsByMessageIDs?: DeliverBodiesOptions["originsByMessageIDs"],
): void {
  const generation = crypto.randomUUID();
  const begin = (
    ctx: RpcContext,
    scope: LoadCoverage["scope"],
    boundary: LoadCoverage["boundary"],
    data: import("@otk/protocol").LoadChunk["data"],
  ): LoadCoverage => {
    const load: LoadCoverage = {
      id: ctx.execution?.key.key ?? crypto.randomUUID(),
      scope,
      boundary,
      generation: scope.kind === "session-messages" ? "pending" : generation,
      revision: 0,
      state: "loading",
    };
    (ctx.execution?.signal ?? ctx.request?.signal)?.throwIfAborted();
    if (ctx.execution?.key) {
      ctx.request?.publish?.({
        t: "load.chunk",
        request: ctx.execution.key,
        epoch: ctx.request.view?.().epoch ?? 0,
        load,
        data,
      });
    }
    return load;
  };
  const lists = new Map<string, SessionListPage>();
  const parseList = (p: Record<string, unknown>): SessionListInput => {
    if (
      Object.keys(p).some((key) =>
        !["directory", "parentID", "query", "before", "limit"].includes(key)
      )
    ) {
      throw new HarnessError("params", "Unknown session list parameter");
    }
    const limit = p.limit ?? SESSION_LIST_SIZE;
    if (
      !Number.isSafeInteger(limit) || Number(limit) < 1 ||
      Number(limit) > MAX_SESSION_LIST_SIZE
    ) {
      throw new HarnessError("params", "Invalid session list size");
    }
    const before = text(p, "before", true);
    if (
      before !== undefined &&
      (!before.length || before.length > MAX_MESSAGE_CURSOR_LENGTH)
    ) {
      throw new HarnessError("params", "Invalid session list cursor");
    }
    return {
      directory: projectPath(text(p, "directory")!),
      parentID: p.parentID === null ? null : sessionID(p, "parentID", true),
      query: text(p, "query", true),
      before,
      limit: Number(limit),
    };
  };
  rpc.register("sessions.identities", {
    execution: readExecution(() => ({ resource: "session-identities" })),
    params(p) {
      if (
        !Array.isArray(p.ids) || p.ids.length > MAX_SESSION_LIST_SIZE ||
        !p.ids.every(isSessionID)
      ) {
        throw new HarnessError(
          "params",
          "Expected bounded qualified session identities",
        );
      }
      return [...new Set(p.ids)] as string[];
    },
    handler: async function readIdentities(ctx, ids) {
      const signal = ctx.execution?.signal ?? ctx.request?.signal;
      const priority = ctx.execution?.admission === "background"
        ? "background"
        : "user";
      function read(keys: readonly string[]) {
        return ctx.sessionReads.identities(keys, signal, priority);
      }
      const rows = await read(ids);
      if (!hierarchy) return rows;
      await hierarchy.prepare(rows, read, signal);
      return rows.map((row) => ({
        ...row,
        hierarchy: hierarchy.node(row.id),
      }));
    },
  });
  const serveList = async (
    ctx: RpcContext,
    input: SessionListInput,
  ): Promise<SessionListPage> => {
    const signal = ctx.execution?.signal ?? ctx.request?.signal ??
      new AbortController().signal;
    const acquired = ctx.sessionReads.list(input);
    const { key } = acquired, cached = lists.get(key);
    const epoch = ctx.request?.view?.().epoch ?? 0;
    const identity = ctx.execution?.key;
    const load: LoadCoverage = {
      id: identity?.key ?? crypto.randomUUID(),
      scope: typeof input.parentID === "string"
        ? {
          kind: "parent-children",
          directory: input.directory,
          parentID: input.parentID,
        }
        : {
          kind: "project-sessions",
          directory: input.directory,
          query: input.query,
          ...(input.parentID === null ? { parentID: null } : {}),
        },
      boundary: { kind: "page", before: input.before, limit: input.limit! },
      generation: cached?.load.generation ?? "pending",
      revision: 0,
      state: "loading",
    };
    signal.throwIfAborted();
    let revision = 0;
    const items = cached?.items.map((item) =>
      hierarchy
        ? {
          ...item,
          hierarchy: hierarchy.node(item.id),
        }
        : item
    ) ?? [];
    if (identity) {
      for (
        let offset = 0;
        offset < items.length || offset === 0;
        offset += publishrows
      ) {
        signal.throwIfAborted();
        ctx.request?.publish?.({
          t: "load.chunk",
          request: identity,
          epoch,
          load: { ...load, revision: revision++ },
          data: {
            kind: "session-list",
            items: items.slice(offset, offset + publishrows),
            older: cached?.older ?? null,
            offset,
          },
        });
      }
    }
    const retained = await ctx.sessionReads.retainedList(input, signal);
    const value = retained ?? await acquired.read(signal);
    if (!retained) {
      await hierarchy?.prepare(
        value.items,
        ctx.sessionReads.identities,
        signal,
      );
    }
    signal.throwIfAborted();
    // A bounded native page can prove a root before background indexing finds
    // it. Admit it to the same roster rather than publishing a list-only root.
    if (!retained && hierarchy && admitDiscovered) {
      admitDiscovered(
        value.items.filter((row) =>
          isDiscoveredRoot(hierarchy.node(row.id), row.id)
        ),
      );
    }
    const result: SessionListPage = {
      items: value.items.map((
        { id, directory, parentID, title, timeCreated },
      ) => ({
        id,
        directory,
        parentID,
        title,
        timeCreated,
        ...(hierarchy
          ? {
            hierarchy: hierarchy.node(id),
          }
          : {}),
      })),
      older: value.older,
      load: {
        ...load,
        generation: value.generation,
        revision: revision + 1,
        state: retained ? "loading" : "complete",
      },
    };
    if (!retained) lists.set(acquired.key, result);
    return result;
  };
  rpc.register("sessions.list", {
    execution: readExecution((p: SessionListInput) => ({
      directory: p.directory,
    })),
    params: parseList,
    handler: serveList,
  });
  function finish(
    ctx: RpcContext,
    value: ContentSession,
  ): ContentSession {
    return !created ? value : ctx.execution
      ? ctx.execution.local((tx) => {
        created(value.directory, tx);
        return value;
      }, createdReceipt.encode)
      : (created(value.directory), value);
  }
  rpc.register("session.get", {
    execution: readExecution((p: { id: string }) => ({ sessionID: p.id })),
    params: (p) => {
      if (p.purpose !== undefined && p.purpose !== "send") {
        throw new HarnessError("params", "Invalid session read purpose");
      }
      return {
        id: sessionID(p)!,
        purpose: p.purpose === "send" ? "send" as const : undefined,
      };
    },
    handler: async (ctx, { id, purpose }) => {
      const load = begin(ctx, { kind: "session-metadata", sessionID: id }, {
        kind: "metadata",
      }, { kind: "session-metadata", session: null });
      const signal = ctx.execution?.signal ?? ctx.request?.signal;
      const session = await ctx.sessionReads.getSession(
        id,
        signal,
        purpose,
      );
      if (!purpose) {
        await hierarchy?.prepare(
          [session],
          ctx.sessionReads.identities,
          signal,
        );
      }
      signal?.throwIfAborted();
      return {
        ...session,
        ...(hierarchy && !purpose
          ? {
            hierarchy: hierarchy.node(id),
          }
          : {}),
        load: { ...load, revision: 1, state: "complete" as const },
      };
    },
  });
  rpc.register("session.children", {
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    params: (p) => ({
      sessionID: sessionID(p)!,
      before: text(p, "before", true),
    }),
    handler: async (ctx, p) =>
      serveList(
        ctx,
        parseList({
          directory: await ctx.sessionDirectory(p.sessionID),
          parentID: p.sessionID,
          before: p.before,
        }),
      ),
  });
  // A notice dismissal is stored on its cause: this Directory verdict.
  rpc.register("sessions.acknowledgeMissing", {
    execution: localExecution(
      (p: { sessionID: string }) => ({ sessionID: p.sessionID }),
      missingAcknowledgedReceipt,
    ),
    params: (p) => {
      const revision = text(p, "revision");
      if (!revision || !/^\d+$/.test(revision)) {
        throw new HarnessError("params", "Invalid notice revision");
      }
      return { sessionID: sessionID(p)!, revision };
    },
    handler: (ctx, { sessionID, revision }) => {
      const instanceID = held &&
        ctx.sessionTarget(sessionID).sessionAdmission?.instanceID;
      return localWrite(
        ctx,
        (tx) =>
          !!instanceID &&
          held!.directory.acknowledge(
            { instanceID, sessionID },
            Number(revision),
            tx,
          ),
        missingAcknowledgedReceipt,
      );
    },
  });
  rpc.register("session.messages", {
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    params(p) {
      if (
        Object.keys(p).some((key) =>
          key !== "sessionID" && key !== "before" && key !== "retryRecovery" &&
          key !== "readOutcome" && key !== "known" &&
          key !== "collapsedTools"
        )
      ) throw new HarnessError("params", "Unknown message page parameter");
      if (
        p.retryRecovery !== undefined && typeof p.retryRecovery !== "boolean"
      ) {
        throw new HarnessError("params", "Invalid response retry intent");
      }
      if (
        p.collapsedTools !== undefined && typeof p.collapsedTools !== "boolean"
      ) {
        throw new HarnessError("params", "Invalid collapsed tools option");
      }
      const before = text(p, "before", true);
      if (p.readOutcome !== undefined && p.readOutcome !== true) {
        throw new HarnessError(
          "params",
          "Invalid transcript read outcome capability",
        );
      }
      if (
        before !== undefined &&
        (!before.length || before.length > MAX_MESSAGE_CURSOR_LENGTH)
      ) throw new HarnessError("params", "Invalid message cursor length");
      const known = p.known === undefined
        ? undefined
        : messageBodyDigests(p.known, MESSAGE_WINDOW_SIZE);
      if (p.known !== undefined && !known) {
        throw new HarnessError("params", "Invalid held message list");
      }
      return {
        sessionID: sessionID(p)!,
        before,
        retryRecovery: p.retryRecovery as boolean | undefined,
        readOutcome: p.readOutcome as true | undefined,
        known,
        collapsedTools: p.collapsedTools as boolean | undefined,
      };
    },
    cancelled: (p, request) =>
      p.before === undefined ? request?.firstPage?.(p.sessionID) : undefined,
    async handler(ctx, p) {
      const settle = p.before === undefined
        ? ctx.request?.firstPage?.(p.sessionID)
        : undefined;
      const signal = ctx.execution?.signal ?? ctx.request?.signal;
      const epoch = ctx.request?.view?.().epoch ?? 0;
      if (settle) signal?.addEventListener("abort", settle, { once: true });
      try {
        signal?.throwIfAborted();
        const target = (held || p.readOutcome)
          ? ctx.sessionTarget(p.sessionID)
          : undefined;
        const instanceID = target?.sessionAdmission?.instanceID;
        const key = instanceID && held
          ? { instanceID, sessionID: p.sessionID }
          : undefined;
        const generation = key ? held?.directory.generation(key) : undefined;
        const newest = p.before === undefined;
        const requireCurrent = () => {
          signal?.throwIfAborted();
          if (
            key &&
            (generation === undefined ||
              !held!.directory.current(key, generation))
          ) {
            // The Directory closed this lifetime: one terminal refusal.
            throw sessionMissing(held!.directory.verdict(key));
          }
        };
        requireCurrent();
        const retainNewest = (page: MessagePage) => {
          if (key && newest && generation !== undefined) {
            return held?.newest(
              key,
              target?.transcript?.rawPage(page) ?? rawHeldPage(page),
              generation,
            );
          }
        };
        // Digests cover the collapsed, labelled form, which is what the reader keeps.
        const collapseTools = p.collapsedTools !== false;
        const deliver = <T extends { items: Message[] }>(value: T): T =>
          deliverBodies(value, p.known, {
            originsByMessageIDs,
            collapseTools,
            onCollapsed: (messageID, part) =>
              collapsedParts.set(p.sessionID, messageID, part),
          });
        const items = key && newest ? held?.messages(key) : undefined;
        const preview = items &&
          (target?.transcript
            ? items.map((row) => target.transcript!.heldPreview(row))
            : items);
        const load = begin(
          ctx,
          { kind: "session-messages", sessionID: p.sessionID },
          { kind: "page", before: p.before, limit: MESSAGE_PAGE_SIZE },
          {
            kind: "message-page",
            page: null,
            ...(preview?.length && generation !== undefined
              ? {
                held: deliver({
                  generation,
                  items: helperStartLabels?.messages({
                    instance: instanceID,
                    directory: ctx.sessionMetadata?.(p.sessionID)?.directory,
                  }, preview) ?? preview,
                }),
              }
              : {}),
          },
        );
        let published = false;
        const page = await ctx.sessionReads.listMessages(p.sessionID, {
          before: p.before,
          foreground: ctx.execution?.admission === undefined
            ? undefined
            : ctx.execution.admission === "interactive",
          retryRecovery: p.retryRecovery,
          publish: function publishNewestPage(page) {
            requireCurrent();
            published = true;
            function sendAcknowledgedPage() {
              requireCurrent();
              if (!ctx.execution?.key) return;
              ctx.request?.publish?.({
                t: "load.chunk",
                request: ctx.execution.key,
                epoch,
                load: {
                  ...load,
                  revision: 1,
                  generation:
                    `${page.version.generation}:${page.version.revision}:${page.clock.epoch}`,
                },
                data: {
                  kind: "message-page",
                  page: deliver(helperStartLabels?.page(page) ?? page),
                },
              });
            }
            retainNewest(page);
            sendAcknowledgedPage();
          },
        }, signal).catch((reason) => {
          if (!(reason instanceof TranscriptReadRace) || !p.readOutcome) {
            throw reason;
          }
          requireCurrent();
          return supersededTranscript({
            ...reason.witness,
            owner: { sessionID: p.sessionID, instanceID },
          });
        });
        requireCurrent();
        if ("kind" in page) {
          return {
            ...page,
            load: { ...load, revision: 2, state: "complete" as const },
          };
        }
        if (!published) retainNewest(page);
        return {
          ...deliver(helperStartLabels?.page(page) ?? page),
          load: {
            ...load,
            generation:
              `${page.version.generation}:${page.version.revision}:${page.clock.epoch}`,
            revision: 2,
            state: "complete" as const,
          },
        };
      } catch (error) {
        settle?.();
        throw error;
      } finally {
        if (settle) signal?.removeEventListener("abort", settle);
      }
    },
  });
  rpc.register("session.part", {
    execution: readExecution((p: {
      sessionID: string;
      messageID: string;
      partID: string;
    }) => ({
      sessionID: p.sessionID,
      resource: `${p.messageID}:${p.partID}`,
    })),
    params(p) {
      if (
        Object.keys(p).some((key) =>
          key !== "sessionID" && key !== "messageID" && key !== "partID"
        )
      ) throw new HarnessError("params", "Unknown session part parameter");
      const messageID = text(p, "messageID");
      const partID = text(p, "partID");
      if (
        !messageID || messageID.length > MAX_MESSAGE_CURSOR_LENGTH ||
        !partID || partID.length > MAX_MESSAGE_CURSOR_LENGTH
      ) throw new HarnessError("params", "Invalid session part identity");
      return { sessionID: sessionID(p)!, messageID, partID };
    },
    async handler(ctx, p) {
      const signal = ctx.execution?.signal ?? ctx.request?.signal;
      signal?.throwIfAborted();
      const target = held ? ctx.sessionTarget(p.sessionID) : undefined;
      const instanceID = target?.sessionAdmission?.instanceID;
      const key = instanceID && held
        ? { instanceID, sessionID: p.sessionID }
        : undefined;
      const generation = key ? held?.directory.generation(key) : undefined;
      const requireCurrent = () => {
        signal?.throwIfAborted();
        if (
          key &&
          (generation === undefined ||
            !held!.directory.current(key, generation))
        ) {
          throw sessionMissing(held!.directory.verdict(key));
        }
      };
      requireCurrent();
      const labelPart = (message: Message, part: Part): Part => {
        if (!helperStartLabels) return part;
        const labelled = helperStartLabels.messages({
          instance: instanceID,
          directory: ctx.sessionMetadata?.(p.sessionID)?.directory,
        }, [{ ...message, parts: [part] }]);
        return labelled[0]?.parts[0] ?? part;
      };
      const isCollapsedTool = (part: Part): boolean =>
        part.kind === "tool" && part.call.collapsed === true;
      // 1. Local SQLite held window (newest 50 messages, always uncollapsed).
      if (key && held) {
        const heldMessage = held.messages(key).find((row) =>
          row.id === p.messageID
        );
        if (heldMessage) {
          const preview = target?.transcript
            ? target.transcript.heldPreview(heldMessage)
            : heldMessage;
          const found = preview.parts.find((part) => part.id === p.partID);
          if (found && !isCollapsedTool(found)) {
            return { part: labelPart(preview, found) };
          }
        }
      }
      // 2. Bounded in-memory LRU of parts recently collapsed by session.messages.
      const cached = collapsedParts.get(p.sessionID, p.messageID, p.partID);
      if (cached && !isCollapsedTool(cached)) {
        return { part: cached };
      }
      // 3. Exact single-message read via snapshotMessages (older pages / post-restart).
      let snapshot: MessagePage | undefined;
      try {
        snapshot = await ctx.sessionReads.snapshotMessages(
          p.sessionID,
          { scope: { messageIDs: [p.messageID], bodyOnly: true } },
          signal,
        );
      } catch (error) {
        if (
          !(error instanceof HarnessError && error.code === "unsupported")
        ) throw error;
      }
      requireCurrent();
      if (snapshot) {
        const msg = snapshot.items.find((row) => row.id === p.messageID);
        const found = msg?.parts.find((part) => part.id === p.partID);
        if (msg && found) {
          const result = labelPart(msg, found);
          collapsedParts.set(p.sessionID, p.messageID, result);
          return { part: result };
        }
      } else {
        // 4. Fallback for minimal/legacy harnesses without snapshotMessages.
        const located = await findPartAcrossMessagePages(
          (before) =>
            ctx.sessionReads.listMessages(
              p.sessionID,
              { ...(before !== undefined ? { before } : {}), foreground: true },
              signal,
            ),
          p.messageID,
          p.partID,
          { onPage: requireCurrent },
        );
        if (located) {
          const result = labelPart(located.message, located.part);
          collapsedParts.set(p.sessionID, p.messageID, result);
          return { part: result };
        }
      }
      throw new HarnessError("not-found", "Tool detail is not available.");
    },
  });
  rpc.register("history.messages", {
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    params(p) {
      if (
        Object.keys(p).some((key) =>
          key !== "sessionID" && key !== "before" && key !== "scope"
        )
      ) {
        throw new HarnessError("params", "Unknown history page parameter");
      }
      const before = text(p, "before", true);
      if (
        before !== undefined &&
        (!before.length || before.length > MAX_MESSAGE_CURSOR_LENGTH)
      ) {
        throw new HarnessError("params", "Invalid history cursor length");
      }
      const scope = p.scope;
      if (
        scope !== undefined && (!scope || typeof scope !== "object" ||
          !Array.isArray(Reflect.get(scope, "messageIDs")) ||
          !Reflect.get(scope, "messageIDs").every((id: unknown) =>
            typeof id === "string" && id.length > 0
          ) ||
          (Reflect.get(scope, "validate") !== undefined &&
            typeof Reflect.get(scope, "validate") !== "boolean") ||
          (Reflect.get(scope, "bodyOnly") !== undefined &&
            (Reflect.get(scope, "bodyOnly") !== true || before !== undefined ||
              Reflect.get(scope, "validate") === true ||
              Reflect.get(scope, "messageIDs").length !== 1)))
      ) {
        throw new HarnessError("params", "Expected archive message identities");
      }
      return {
        sessionID: sessionID(p)!,
        before,
        scope: scope as
          | import("@otk/protocol").MessageSnapshotScope
          | undefined,
      };
    },
    handler(ctx, p) {
      return ctx.sessionReads.snapshotMessages(
        p.sessionID,
        { before: p.before, ...(p.scope ? { scope: p.scope } : {}) },
        ctx.execution?.signal ?? ctx.request?.signal,
      );
    },
  });
  rpc.register("session.create", {
    execution: {
      ...nativeExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        createdReceipt,
      ),
      recover: (ctx, record, execution) => {
        if (record.receipt_kind !== createdReceipt.kind) {
          return Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          });
        }
        const value = createdReceipt.restore(record);
        requireSessionSource(
          receiptTarget(ctx, record),
          value.id,
          value.parentID,
        );
        return Promise.resolve({
          state: "complete",
          result: record.state === "succeeded"
            ? value
            : finish({ ...ctx, execution }, value),
        });
      },
    },
    params: (p) => ({
      directory: text(p, "directory")!,
      title: text(p, "title", true),
      parentID: sessionID(p, "parentID", true),
      instance: text(p, "instance", true),
    }),
    async handler(ctx, p) {
      const scope = { directory: p.directory, instance: p.instance };
      const target = p.parentID
        ? ctx.prepareSessionTarget
          ? await ctx.prepareSessionTarget(p.parentID, ctx.execution)
          : await pinTarget(ctx, () => ctx.sessionTarget(p.parentID!))
        : ctx.preparePlacedTarget
        ? await ctx.preparePlacedTarget(scope, ctx.execution)
        : ctx.placedTarget(scope, ctx.execution);
      requireSessionSource(target, p.parentID);
      const { instance: _instance, ...input } = p;
      const session = await nativeEffect(
        ctx,
        (operation) =>
          target.harness.core.createSession(input, operation).then((value) =>
            admitCreated(target, value)
          ),
        createdReceipt,
      );
      return finish(ctx, session);
    },
  });
}
