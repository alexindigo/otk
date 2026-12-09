// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import { type Harness, HarnessError } from "@otk/harness";
import { capability, unsupported } from "./session-capability.ts";
import {
  type BranchArchive,
  isRealPrompt,
  legacyBranchKey,
  type LegacyBranchReceipt,
  type Message,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  type NativeSource,
  promptBranchBoundary,
  type PromptPart,
  type RequestReceipts,
  type RevertInfo,
  SAVED_BRANCH_CHUNK,
  SAVED_BRANCH_LIST_PAGE,
  type SavedBranchSummary,
  type SavedBranchWitness,
  sha256,
  unpackBranch,
} from "@otk/protocol";
import type {
  BranchScope,
  DurableStore,
  SavedBranches,
  StoreWrite,
} from "@otk/store";
import { unknownReceiptWrite } from "../requests/durable-repository.ts";
import type { ApplicationWrite } from "../storage/durable-commands.ts";
import {
  acknowledgedBranchValue,
  invalidSavedBranch as invalid,
  type SavedBranchCompletionCommands,
  savedBranchEffects,
  type SavedBranchStandaloneCommands,
} from "../storage/saved-branch-commands.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import type { MetadataReceipt } from "../requests/policies.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "savedBranches.write": null;
    "savedBranches.capture": SavedBranchSummary;
    "savedBranches.import": LegacyBranchReceipt;
  }
}

const stale = () =>
  new HarnessError(
    "conflict",
    "The staged conversation changed before it could be saved",
  );
const integer = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid();
  }
  return value;
};
const key = (p: Record<string, unknown>, name: string) => {
  const value = text(p, name)!;
  if (value.length > 4096 || value.includes("\0")) throw invalid();
  return value;
};
const uuid = (p: Record<string, unknown>, name: string) => {
  const value = key(p, name);
  if (!/^[a-f\d-]{36}$/.test(value)) throw invalid();
  return value;
};
const profile = (p: Record<string, unknown>) => uuid(p, "profile");
const reference = (p: Record<string, unknown>) => ({
  id: uuid(p, "id"),
  profile: profile(p),
});
const wait = <T>(ctx: RpcContext, result: Promise<T>) =>
  ctx.execution?.wait?.(result) ?? result;
const yieldWork = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sameIDs = (a: readonly string[], b?: readonly string[]) =>
  a.length === b?.length && a.every((id, i) => id === b[i]);

interface BranchCaptureWork {
  target: SessionTarget;
  signal?: AbortSignal;
  wait<T>(result: Promise<T>): Promise<T>;
}

export type PreservePromptBranch = (
  owner: BranchScope,
  sessionID: string,
  revert: RevertInfo,
  work: BranchCaptureWork,
) => Promise<boolean>;

/** Join an admitted archive capture before making an automatic copy. Only
 * active work is joined; abandoned provisional rows cannot hold the outbox. */
export function createBranchCaptureFlights() {
  const active = new Map<string, Set<Promise<unknown>>>();

  function captureKey(owner: BranchScope, session: string, boundary: string) {
    return JSON.stringify([owner.principal, owner.profile, session, boundary]);
  }

  async function track<T>(
    owner: BranchScope,
    session: string,
    boundary: string,
    capture: () => Promise<T>,
  ): Promise<T> {
    const key = captureKey(owner, session, boundary);
    const group = active.get(key) ?? new Set();
    const job = Promise.resolve().then(capture);
    group.add(job);
    active.set(key, group);
    try {
      return await job;
    } finally {
      group.delete(job);
      if (!group.size) active.delete(key);
    }
  }

  function current(owner: BranchScope, session: string, boundary: string) {
    return [...(active.get(captureKey(owner, session, boundary)) ?? [])];
  }

  return { track, current };
}

const summary = metadataReceipt(
  "savedBranches.capture",
  (value): RequestReceipts["savedBranches.capture"] => {
    const p = object(value);
    const committedAt = p.committedAt === undefined
      ? undefined
      : integer(p.committedAt);
    if (typeof p.pending !== "boolean") throw invalid();
    return {
      id: uuid(p, "id"),
      session: sessionID(p, "session")!,
      boundary: key(p, "boundary"),
      created: integer(p.created),
      records: integer(p.records),
      bytes: integer(p.bytes),
      pending: p.pending,
      ...(committedAt === undefined ? {} : { committedAt }),
    };
  },
);
const written = metadataReceipt("savedBranches.write", (value) => {
  if (value !== null) throw invalid();
  return null;
});
const globalScope = () => ({});
const importReceipt = metadataReceipt(
  "savedBranches.import",
  (value): LegacyBranchReceipt => {
    const row = object(value);
    if (
      row.state !== "staging" && row.state !== "published" &&
      row.state !== "retired"
    ) throw invalid();
    return { id: uuid(row, "id"), state: row.state };
  },
);

export const savedBranchReceipts = {
  written,
  summary,
  imported: importReceipt,
};

const importIdentity = (p: Record<string, unknown>) => {
  const legacyKey = key(p, "legacyKey"), digest = text(p, "digest")!;
  if (!/^[0-9a-f]{64}$/.test(digest)) throw invalid();
  const identity = legacyBranchKey(legacyKey);
  sessionID(identity, "session");
  return { profile: profile(p), legacyKey, digest, identity };
};

export function registerSavedBranches(
  rpc: RpcRegistry,
  harness: Harness,
  store: SavedBranches,
  writer?: Pick<DurableStore<ApplicationWrite, unknown>, "execute">,
): PreservePromptBranch {
  const captures = createBranchCaptureFlights();
  const effects = savedBranchEffects(store);
  type LocalName = keyof SavedBranchCompletionCommands;
  type StandaloneName = keyof SavedBranchStandaloneCommands;
  type Local = {
    [K in LocalName]: {
      name: K;
      input: Omit<
        SavedBranchCompletionCommands[K]["input"],
        "key" | "expectedSeq"
      >;
    };
  }[LocalName];
  type Standalone = {
    [K in StandaloneName]: {
      name: K;
      input: SavedBranchStandaloneCommands[K]["input"];
    };
  }[StandaloneName];
  function complete<R>(
    ctx: RpcContext,
    command: Local,
    effect: (tx: StoreWrite) => R,
    receipt: MetadataReceipt<R>,
  ): R | Promise<R> {
    if (ctx.execution?.localCommand) {
      return acknowledgedBranchValue(
        ctx.execution.localCommand(command),
      ) as Promise<R>;
    }
    if (writer) {
      throw new Error("Saved branch receipt requires durable execution");
    }
    return localWrite(ctx, effect, receipt);
  }
  function standalone<C extends Standalone>(
    work: Pick<BranchCaptureWork, "wait">,
    command: C,
    direct: () => SavedBranchStandaloneCommands[C["name"]]["result"],
  ) {
    return writer
      ? work.wait(acknowledgedBranchValue(writer.execute(command)))
      : direct();
  }
  if (harness.capabilities.history && harness.core.snapshotMessages) {
    rpc.capabilities.add("savedBranches");
  }
  const register: RpcRegistry["register"] = (method, definition) =>
    rpc.register(method, { ...definition, legacyCapability: "savedBranches" });
  const scope = async (
    ctx: RpcContext,
    profile: string,
  ): Promise<BranchScope> => {
    const principal = ctx.execution?.principal;
    if (!principal) {
      throw new HarnessError(
        "forbidden",
        "Saved branches require an authenticated request",
      );
    }
    return { principal, profile: await wait(ctx, sha256(profile)) };
  };
  async function reclaim(
    work: Pick<BranchCaptureWork, "wait" | "signal">,
    owner: BranchScope,
    id: string,
  ) {
    const input = { owner, id };
    for (;;) {
      work.signal?.throwIfAborted();
      if (
        !await standalone(
          work,
          { name: "savedBranches.reclaim", input },
          () => effects.reclaim(input),
        )
      ) return;
      await work.wait(yieldWork());
    }
  }
  register("savedBranches.importStatus", {
    params: importIdentity,
    execution: readExecution(globalScope),
    handler: async (ctx, p) =>
      store.legacy(await scope(ctx, p.profile), p.legacyKey, p.digest) ?? null,
  });
  register("savedBranches.importBegin", {
    params(p) {
      const legacy = importIdentity(p);
      if (
        p.id !== legacy.identity.id ||
        p.sessionID !== legacy.identity.session ||
        typeof p.pending !== "boolean"
      ) throw invalid();
      return {
        ...legacy,
        id: legacy.identity.id,
        boundary: key(p, "boundary"),
        created: integer(p.created),
        pending: p.pending,
        committedAt: p.committedAt === undefined
          ? undefined
          : integer(p.committedAt),
      };
    },
    execution: {
      ...localExecution(globalScope, importReceipt),
      durable: "savedBranches.importBegin",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const { legacyKey, digest, id, boundary, created, pending, committedAt } =
        p;
      const input = {
        owner,
        legacyKey,
        digest,
        branch: {
          id,
          session: p.identity.session,
          boundary,
          created,
          pending,
          committedAt,
          witness: "legacy",
        },
      };
      return complete(
        ctx,
        { name: "savedBranches.importBegin", input },
        (tx) => effects.importBegin(input, tx),
        importReceipt,
      );
    },
  });
  register("savedBranches.importChunk", {
    params(p) {
      const data = text(p, "data")!;
      if (
        data.length > Math.ceil(SAVED_BRANCH_CHUNK / 3) * 4 ||
        typeof p.last !== "boolean"
      ) throw invalid();
      const payload = decodeBase64(data);
      if (!payload.length || payload.length > SAVED_BRANCH_CHUNK) {
        throw invalid();
      }
      return {
        ...importIdentity(p),
        offset: integer(p.offset),
        last: p.last,
        payload,
      };
    },
    execution: {
      ...localExecution(globalScope, written),
      durable: "savedBranches.importChunk",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const { legacyKey, digest, offset, payload, last } = p;
      const input = { owner, legacyKey, digest, offset, payload, last };
      return complete(
        ctx,
        { name: "savedBranches.importChunk", input },
        (tx) => effects.importChunk(input, tx),
        written,
      );
    },
  });
  register("savedBranches.importFinish", {
    params: importIdentity,
    execution: {
      ...localExecution(globalScope, importReceipt),
      durable: "savedBranches.importFinish",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const receipt = store.legacy(owner, p.legacyKey, p.digest);
      if (!receipt) throw invalid();
      function finish(validated?: string) {
        const input = {
          owner,
          legacyKey: p.legacyKey,
          digest: p.digest,
          validated,
        };
        return complete(
          ctx,
          { name: "savedBranches.importFinish", input },
          (tx) => effects.importFinish(input, tx),
          importReceipt,
        );
      }
      if (receipt.state !== "staging") return finish();
      const provisional = store.provisional(owner, receipt.id);
      if (provisional?.records !== 1) throw invalid();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const segments: string[] = [];
      let offset = 0;
      for (;;) {
        ctx.execution?.signal.throwIfAborted();
        const next = store.chunk(owner, receipt.id, 0, offset, true);
        if (!next || next.type !== "legacy") throw invalid();
        segments.push(decoder.decode(next.payload, { stream: !next.last }));
        offset += next.payload.length;
        if (next.last) break;
        await wait(ctx, yieldWork());
      }
      const body = segments.join("");
      if (await wait(ctx, sha256(body)) !== p.digest) throw invalid();
      const parsed = object(JSON.parse(body));
      const legacy = parsed.schema === 2
        ? object(unpackBranch(parsed as unknown as BranchArchive))
        : parsed;
      if (
        legacy.schema !== 1 || legacy.id !== provisional.id ||
        object(legacy.session).id !== provisional.session ||
        legacy.boundary !== provisional.boundary ||
        legacy.created !== provisional.created ||
        legacy.pending !== provisional.pending ||
        legacy.committedAt !== provisional.committedAt ||
        !Array.isArray(legacy.messages) || !Array.isArray(legacy.drafts) ||
        !Array.isArray(legacy.prompts) ||
        !legacy.messages.every((value) => {
          const row = object(value);
          return typeof row.id === "string" &&
            row.sessionID === provisional.session && Array.isArray(row.parts);
        })
      ) throw invalid();
      return finish(receipt.id);
    },
  });
  register("savedBranches.list", {
    params(p) {
      const after = p.after === undefined ? undefined : object(p.after);
      return {
        profile: profile(p),
        sessionID: sessionID(p)!,
        after: after &&
          { id: uuid(after, "id"), created: integer(after.created) },
      };
    },
    execution: readExecution(globalScope),
    handler: async (ctx, p) =>
      store.list(
        await scope(ctx, p.profile),
        p.sessionID,
        SAVED_BRANCH_LIST_PAGE,
        p.after,
      ),
  });
  register("savedBranches.summary", {
    params: reference,
    execution: readExecution(globalScope),
    handler: async (ctx, p) =>
      store.get(await scope(ctx, p.profile), p.id) ?? null,
  });
  register("savedBranches.read", {
    params: (p) => ({
      ...reference(p),
      ordinal: integer(p.ordinal),
      offset: integer(p.offset),
    }),
    execution: readExecution(globalScope),
    async handler(ctx, p) {
      const chunk = store.chunk(
        await scope(ctx, p.profile),
        p.id,
        p.ordinal,
        p.offset,
      );
      return chunk
        ? {
          type: chunk.type,
          data: encodeBase64(chunk.payload),
          last: chunk.last,
        }
        : null;
    },
  });
  register("savedBranches.begin", {
    params(p) {
      const boundary = key(p, "boundary");
      const ids = p.restoredIDs;
      if (
        ids !== undefined &&
        (!Array.isArray(ids) || !ids.includes(boundary) ||
          new Set(ids).size !== ids.length || !ids.every((value) =>
            typeof value === "string" && value.length > 0 &&
            value.length <= 4096
          ))
      ) {
        throw invalid();
      }
      return {
        ...reference(p),
        sessionID: sessionID(p)!,
        boundary,
        created: integer(p.created),
        restoredIDs: ids as string[] | undefined,
        stage: text(p, "stage", true),
      };
    },
    execution: {
      ...preparedLocalExecution(globalScope, written),
      durable: "savedBranches.begin",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const target = ctx.sessionTarget(p.sessionID);
      capability(target, "history");
      const core = rpc.context.sessionReads.for(target);
      const snapshot = core.snapshotMessages?.bind(core) ??
        unsupported("savedBranches.begin");
      const current = await wait(
        ctx,
        core.getSession(p.sessionID, ctx.execution?.signal),
      );
      const pending = !p.restoredIDs;
      function begin(witness: string) {
        const input = {
          owner,
          branch: {
            id: p.id,
            session: p.sessionID,
            boundary: p.boundary,
            created: p.created,
            pending,
            witness,
          },
        };
        return complete(ctx, { name: "savedBranches.begin", input }, (tx) =>
          effects.begin(input, tx), written);
      }
      const alreadySaved = pending && p.stage &&
        store.stageWitness(owner, p.sessionID, p.boundary, p.stage);
      if (alreadySaved) {
        return begin(alreadySaved);
      }
      if (
        pending ? current.revert?.boundaryID !== p.boundary : !!current.revert
      ) {
        throw stale();
      }
      const ids = p.restoredIDs ?? current.revert!.messageIDs;
      const capture = await wait(
        ctx,
        snapshot(
          p.sessionID,
          { scope: { messageIDs: ids, validate: true } },
          ctx.execution?.signal,
        ),
      );
      if (
        capture.session.revert?.boundaryID !==
          (pending ? p.boundary : undefined)
      ) {
        throw stale();
      }
      const witness = JSON.stringify({
        stage: pending ? promptBranchBoundary(current) ?? undefined : undefined,
        boundary: p.boundary,
        epoch: capture.clock.epoch,
        ids,
        revisions: capture.revisions ?? {},
      });
      return begin(witness);
    },
  });
  register("savedBranches.draftChunk", {
    params(p) {
      const data = text(p, "data")!;
      if (
        data.length > Math.ceil(SAVED_BRANCH_CHUNK / 3) * 4 ||
        typeof p.last !== "boolean" || p.type !== "draft"
      ) throw invalid();
      const payload = decodeBase64(data);
      if (!payload.length || payload.length > SAVED_BRANCH_CHUNK) {
        throw invalid();
      }
      return {
        ...reference(p),
        ordinal: integer(p.ordinal),
        offset: integer(p.offset),
        payload,
        last: p.last,
        edit: p.edit === undefined ? undefined : uuid(p, "edit"),
      };
    },
    execution: {
      ...localExecution(globalScope, written),
      durable: "savedBranches.draftChunk",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const { id, ordinal, offset, payload, last, edit } = p;
      const input = { owner, id, ordinal, offset, payload, last, edit };
      return complete(
        ctx,
        { name: "savedBranches.draftChunk", input },
        (tx) => effects.append({ ...input, type: "draft" }, tx),
        written,
      );
    },
  });
  register("savedBranches.settle", {
    params: reference,
    execution: {
      ...preparedLocalExecution(globalScope, written),
      durable: "savedBranches.settle",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const branch = store.get(owner, p.id);
      if (!branch) throw stale();
      const target = ctx.sessionTarget(branch.session);
      capability(target, "history");
      if (!target.harness.core.snapshotMessages) {
        unsupported("savedBranches.settle");
      }
      const native = await wait(
        ctx,
        rpc.context.sessionReads.for(target).getSession(
          branch.session,
          ctx.execution?.signal,
        ),
      );
      if (native.revert?.boundaryID === branch.boundary) throw stale();
      const committed = target.harness.capabilities.revertCommit?.latest(
        branch.session,
      );
      const committedAt = committed?.boundaryID === branch.boundary
        ? committed.at
        : undefined;
      const input = { owner, id: p.id, committedAt };
      return complete(
        ctx,
        { name: "savedBranches.settle", input },
        (tx) => effects.settle(input, tx),
        written,
      );
    },
  });

  async function materialize(
    work: BranchCaptureWork,
    source: Harness["capabilities"]["source"],
    session: string,
    message: Message,
  ) {
    const holders: { source?: NativeSource }[] = [message];
    for (const part of message.parts) {
      if ("source" in part) holders.push(part);
      if (part.kind !== "tool") continue;
      const calls = [part.call];
      for (const call of calls) {
        holders.push(call);
        calls.push(...call.children ?? []);
      }
    }
    for (const holder of holders) {
      if (!holder.source?.ref) continue;
      const { ref, ...safe } = holder.source;
      if (!source) {
        throw new HarnessError(
          "unsupported",
          "Conversation source is unavailable",
        );
      }
      holder.source = {
        ...safe,
        ...await work.wait(
          source.getSource(session, ref, work.signal),
        ),
      };
    }
  }

  async function capturePrepared(
    owner: BranchScope,
    p: { id: string; sessionID: string; drafts: number },
    work: BranchCaptureWork,
    publish: (
      ordinal: number,
    ) => SavedBranchSummary | Promise<SavedBranchSummary>,
  ): Promise<SavedBranchSummary> {
    const staged = store.provisional(owner, p.id);
    if (
      !staged || staged.session !== p.sessionID || staged.records !== p.drafts
    ) throw stale();
    const witness = JSON.parse(staged.witness) as SavedBranchWitness;
    const { signal, target } = work;
    const valid = (page: MessagePage, ids: string[]) => {
      if (
        page.clock.epoch !== witness.epoch ||
        page.session.revert?.boundaryID !==
          (staged.pending ? witness.boundary : undefined) ||
        ids.some((id) =>
          !Number.isSafeInteger(witness.revisions[id]) ||
          witness.revisions[id] !== page.revisions?.[id]
        )
      ) throw stale();
    };
    let ordinal = p.drafts;
    const put = async (type: string, value: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      for (
        let offset = 0;
        offset < bytes.length;
        offset += SAVED_BRANCH_CHUNK
      ) {
        signal?.throwIfAborted();
        const end = Math.min(offset + SAVED_BRANCH_CHUNK, bytes.length);
        const input = {
          owner,
          id: p.id,
          ordinal,
          type,
          offset,
          payload: bytes.subarray(offset, end),
          last: end === bytes.length,
        };
        await standalone(
          work,
          { name: "savedBranches.appendCapture", input },
          () => effects.append(input),
        );
        await work.wait(yieldWork());
      }
      ordinal++;
    };
    const turnIDs = new Set<string>();
    let published = false;
    async function finish() {
      signal?.throwIfAborted();
      const saved = await publish(ordinal);
      published = true;
      if (saved.id !== p.id) await reclaim(work, owner, p.id);
      return saved;
    }
    try {
      if (staged.pending && store.exactCopy(owner, p.sessionID, witness)) {
        return await finish();
      }
      const history = capability(target, "history");
      const { capabilities: { source } } = target.harness;
      const core = rpc.context.sessionReads.for(target);
      const snapshot = core.snapshotMessages?.bind(core) ??
        unsupported("savedBranches.capture");
      for (let i = 0; i < witness.ids.length; i += MESSAGE_PAGE_SIZE) {
        const ids = witness.ids.slice(i, i + MESSAGE_PAGE_SIZE);
        const page = await work.wait(
          snapshot(p.sessionID, { scope: { messageIDs: ids } }, signal),
        );
        valid(page, ids);
        if (!i) await put("session", page.session);
        for (const id of ids) {
          const found = page.items.find((row) => row.id === id);
          if (!found) throw stale();
          const message = structuredClone(found);
          await materialize(work, source, p.sessionID, message);
          if (isRealPrompt(message)) {
            const entry = await work.wait(
              history.entry(p.sessionID, id, signal),
            );
            if (!entry) throw stale();
            const parts: PromptPart[] = [];
            for (const part of entry.parts) {
              if (part.kind === "file" && part.source === "history") {
                const upload = await work.wait(
                  history.attachment({
                    messageID: part.messageID,
                    partID: part.partID,
                  }, signal),
                );
                parts.push(upload);
                const preview = message.parts.find((value) =>
                  value.id === part.partID
                );
                if (preview?.kind === "file") {
                  preview.url =
                    `data:${upload.mime};base64,${upload.dataBase64}`;
                }
              } else parts.push(part);
            }
            await put("prompt", {
              messageID: id,
              entry: { ...entry, parts },
            });
          }
          await put("message", message);
        }
        for (const [turnID, turn] of Object.entries(page.turns)) {
          if (turnIDs.has(turnID)) continue;
          turnIDs.add(turnID);
          await put("turn", [turnID, turn]);
        }
      }
      for (let i = 0; i < witness.ids.length; i += MESSAGE_PAGE_SIZE) {
        const ids = witness.ids.slice(i, i + MESSAGE_PAGE_SIZE);
        valid(
          await work.wait(
            snapshot(p.sessionID, {
              scope: { messageIDs: ids, validate: true },
            }, signal),
          ),
          ids,
        );
      }
      const current = await work.wait(core.getSession(p.sessionID, signal));
      if (
        staged.pending
          ? current.revert?.boundaryID !== witness.boundary ||
            !sameIDs(witness.ids, current.revert?.messageIDs)
          : !!current.revert
      ) throw stale();
      return await finish();
    } catch (cause) {
      signal?.throwIfAborted();
      // The worker may have committed. Do not publish, retry, or clean up
      // against an indeterminate generation.
      if (published || unknownReceiptWrite(cause)) throw cause;
      if (staged.pending && store.exactCopy(owner, p.sessionID, witness)) {
        return await finish();
      }
      const input = { owner, id: p.id };
      if (
        await standalone(
          work,
          { name: "savedBranches.retireCapture", input },
          () => effects.retire(input, false),
        )
      ) {
        await reclaim(work, owner, p.id);
      }
      throw cause;
    }
  }

  register("savedBranches.capture", {
    params: (p) => ({
      ...reference(p),
      sessionID: sessionID(p)!,
      drafts: integer(p.drafts),
    }),
    execution: {
      ...preparedLocalExecution(globalScope, summary),
      durable: "savedBranches.capture",
    },
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const staged = store.provisional(owner, p.id);
      if (!staged || staged.session !== p.sessionID) throw stale();
      function capture() {
        return capturePrepared(owner, p, {
          target: ctx.sessionTarget(p.sessionID),
          signal: ctx.execution?.signal,
          wait: (result) => wait(ctx, result),
        }, (count) => {
          const input = { owner, id: p.id, count, drafts: p.drafts };
          return complete(
            ctx,
            { name: "savedBranches.capture", input },
            (tx) => effects.finish(input, tx),
            summary,
          );
        });
      }
      return await (staged.pending
        ? captures.track(owner, p.sessionID, staged.boundary, capture)
        : capture());
    },
  });
  for (
    const [method, published] of [["savedBranches.delete", true], [
      "savedBranches.cancel",
      false,
    ]] as const
  ) {
    register(method, {
      params: reference,
      execution: { ...localExecution(globalScope, written), durable: method },
      async handler(ctx, p) {
        const owner = await scope(ctx, p.profile);
        const input = { owner, id: p.id };
        const result = await complete(ctx, { name: method, input }, (tx) => {
          effects.retire(input, published, tx);
          return null;
        }, written);
        await reclaim(
          {
            signal: ctx.execution?.signal,
            wait: (result) => wait(ctx, result),
          },
          owner,
          p.id,
        );
        return result;
      },
    });
  }

  return async function preservePromptBranch(owner, sessionID, revert, work) {
    const { target, signal } = work;
    const core = rpc.context.sessionReads.for(target);
    if (!target.harness.capabilities.history || !core.snapshotMessages) {
      return false;
    }
    const admitted = captures.current(owner, sessionID, revert.boundaryID);
    if (admitted.length) await work.wait(Promise.allSettled(admitted));
    signal?.throwIfAborted();
    const page = await work.wait(core.snapshotMessages(sessionID, {
      scope: { messageIDs: revert.messageIDs, validate: true },
    }, signal));
    // Validate-only pages return revisions for the exact requested IDs, but
    // V2 deliberately omits the expanded revert tail from this cheap read.
    if (page.session.revert?.boundaryID !== revert.boundaryID) return false;
    const witness: SavedBranchWitness = {
      stage: promptBranchBoundary({ ...page.session, revert }) ?? undefined,
      boundary: revert.boundaryID,
      epoch: page.clock.epoch,
      ids: revert.messageIDs,
      revisions: page.revisions ?? {},
    };
    if (store.exactCopy(owner, sessionID, witness)) return true;
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const input = {
      owner,
      branch: {
        id,
        session: sessionID,
        boundary: revert.boundaryID,
        created: Date.now(),
        pending: true,
        witness: JSON.stringify(witness),
      },
    };
    await standalone(
      work,
      { name: "savedBranches.stagePrompt", input },
      () => effects.begin(input),
    );
    await capturePrepared(
      owner,
      { id, sessionID, drafts: 0 },
      work,
      (count) => {
        const input = { owner, id, count, drafts: 0 };
        return standalone(
          work,
          { name: "savedBranches.finishPrompt", input },
          () => effects.finish(input),
        );
      },
    );
    return true;
  };
}
