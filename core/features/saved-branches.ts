// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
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
import { type BranchScope, SavedBranches } from "@otk/store";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry, SessionTarget } from "../ws/registry.ts";

declare module "@otk/protocol" {
  interface RequestReceipts {
    "savedBranches.write": null;
    "savedBranches.capture": SavedBranchSummary;
    "savedBranches.import": LegacyBranchReceipt;
  }
}

const invalid = () =>
  new HarnessError("params", "Invalid saved branch parameters");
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

type ArchiveWitness = ReturnType<
  NonNullable<Harness["core"]["retainArchiveWitness"]>
>;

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
): PreservePromptBranch {
  const captures = createBranchCaptureFlights();
  const witnesses = new Map<string, ArchiveWitness>();
  const witnessKey = (owner: BranchScope, id: string) =>
    JSON.stringify([owner.principal, owner.profile, id]);
  function retainWitness(
    owner: BranchScope,
    id: string,
    target: SessionTarget,
    session: string,
    ids: readonly string[],
    request?: RpcContext["request"],
  ): ArchiveWitness | undefined {
    const { core } = target.harness;
    if (!core.retainArchiveWitness) return;
    request?.signal.throwIfAborted();
    const key = witnessKey(owner, id);
    if (witnesses.has(key)) throw stale();
    const native = core.retainArchiveWitness(session, ids);
    const cleanup: { detach?: () => void } = {};
    const owned: ArchiveWitness = {
      signal: native.signal,
      matches: (epoch, revisions) => native.matches(epoch, revisions),
      release,
    };
    function release() {
      if (witnesses.get(key) !== owned) return;
      witnesses.delete(key);
      native.signal.removeEventListener("abort", release);
      cleanup.detach?.();
      native.release();
    }
    witnesses.set(key, owned);
    native.signal.addEventListener("abort", release, { once: true });
    const detach = request?.defer(release);
    if (typeof detach === "function") cleanup.detach = detach;
    return owned;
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
  const reclaim = async (ctx: RpcContext, owner: BranchScope, id: string) => {
    while (store.reclaim(owner, id)) await wait(ctx, yieldWork());
  };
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
    execution: localExecution(globalScope, importReceipt),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      return localWrite(ctx, (tx) => {
        const existing = store.legacy(owner, p.legacyKey, p.digest);
        if (existing) return existing;
        store.begin(owner, {
          ...p,
          session: p.identity.session,
          witness: "legacy",
          legacy: { key: p.legacyKey, digest: p.digest },
        }, tx);
        return { id: p.id, state: "staging" };
      }, importReceipt);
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
    execution: localExecution(globalScope, written),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      return localWrite(ctx, (tx) => {
        const receipt = store.legacy(owner, p.legacyKey, p.digest);
        if (!receipt) throw invalid();
        if (
          receipt.state === "staging" &&
          !store.sameChunk(owner, receipt.id, 0, p.offset, p.payload)
        ) {
          store.append(
            owner,
            receipt.id,
            0,
            "legacy",
            p.offset,
            p.payload,
            p.last,
            tx,
          );
        }
        return null;
      }, written);
    },
  });
  register("savedBranches.importFinish", {
    params: importIdentity,
    execution: localExecution(globalScope, importReceipt),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const receipt = store.legacy(owner, p.legacyKey, p.digest);
      if (!receipt) throw invalid();
      if (receipt.state !== "staging") {
        return localWrite(ctx, () => receipt, importReceipt);
      }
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
      const parsed = object(parseJson(body));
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
      return localWrite(ctx, (tx) => {
        const current = store.legacy(owner, p.legacyKey, p.digest);
        if (!current) throw invalid();
        if (current.state !== "staging") return current;
        store.finalize(owner, receipt.id, 1, tx);
        return { id: receipt.id, state: "published" };
      }, importReceipt);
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
    execution: preparedLocalExecution(globalScope, written),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const target = ctx.sessionTarget(p.sessionID);
      capability(target, "history");
      const reads = rpc.context.sessionReads.for(target);
      const snapshot = reads.snapshotMessages ??
        unsupported("savedBranches.begin");
      const current = await wait(
        ctx,
        reads.getSession(p.sessionID, ctx.execution?.signal),
      );
      const pending = !p.restoredIDs;
      const alreadySaved = pending && p.stage &&
        store.stageWitness(owner, p.sessionID, p.boundary, p.stage);
      if (
        !alreadySaved &&
        (pending ? current.revert?.boundaryID !== p.boundary : !!current.revert)
      ) {
        throw stale();
      }
      const ids = alreadySaved
        ? (parseJson(alreadySaved) as SavedBranchWitness).ids
        : p.restoredIDs ?? current.revert!.messageIDs;
      // There must be an abandonment owner for the interval between RPCs.
      if (target.harness.core.retainArchiveWitness && !ctx.request) {
        throw stale();
      }
      const lease = retainWitness(
        owner,
        p.id,
        target,
        p.sessionID,
        ids,
        ctx.request,
      );
      try {
        let witness = alreadySaved || undefined;
        if (!witness) {
          const capture = await wait(
            ctx,
            snapshot(
              p.sessionID,
              { scope: { messageIDs: ids, validate: true } },
              ctx.execution?.signal,
            ),
          );
          const revisions = capture.revisions ?? {};
          if (
            capture.session.revert?.boundaryID !==
              (pending ? p.boundary : undefined) ||
            (lease && !lease.matches(capture.clock.epoch, revisions))
          ) {
            throw stale();
          }
          witness = JSON.stringify({
            stage: pending
              ? promptBranchBoundary(current) ?? undefined
              : undefined,
            boundary: p.boundary,
            epoch: capture.clock.epoch,
            ids,
            revisions,
          });
        }
        const prepared = witness;
        return localWrite(ctx, (tx) => {
          store.begin(owner, {
            ...p,
            session: p.sessionID,
            pending,
            witness: prepared,
          }, tx);
          return null;
        }, written);
      } catch (cause) {
        lease?.release();
        throw cause;
      }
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
    execution: localExecution(globalScope, written),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      return localWrite(ctx, (tx) => {
        store.append(
          owner,
          p.id,
          p.ordinal,
          "draft",
          p.offset,
          p.payload,
          p.last,
          tx,
          p.edit,
        );
        return null;
      }, written);
    },
  });
  register("savedBranches.settle", {
    params: reference,
    execution: preparedLocalExecution(globalScope, written),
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
      return localWrite(ctx, (tx) => {
        store.settle(
          owner,
          p.id,
          committed?.boundaryID === branch.boundary ? committed.at : undefined,
          tx,
        );
        return null;
      }, written);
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
    publish: (ordinal: number) => SavedBranchSummary,
    lease: ArchiveWitness | undefined,
  ): Promise<SavedBranchSummary> {
    const staged = store.provisional(owner, p.id);
    if (
      !staged || staged.session !== p.sessionID || staged.records !== p.drafts
    ) throw stale();
    const witness = parseJson(staged.witness) as SavedBranchWitness;
    const { signal, target } = work;
    const currentWitness = () => {
      if (
        target.harness.core.retainArchiveWitness &&
        !lease?.matches(witness.epoch, witness.revisions)
      ) throw stale();
    };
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
        store.append(
          owner,
          p.id,
          ordinal,
          type,
          offset,
          bytes.subarray(offset, end),
          end === bytes.length,
        );
        await work.wait(yieldWork());
      }
      ordinal++;
    };
    const turnIDs = new Set<string>();
    async function finish() {
      signal?.throwIfAborted();
      const saved = publish(ordinal);
      if (saved.id !== p.id) {
        while (store.reclaim(owner, p.id)) await work.wait(yieldWork());
      }
      return saved;
    }
    try {
      if (staged.pending && store.exactCopy(owner, p.sessionID, witness)) {
        return await finish();
      }
      currentWitness();
      const history = capability(target, "history");
      const { capabilities: { source } } = target.harness;
      const reads = rpc.context.sessionReads.for(target);
      const snapshot = reads.snapshotMessages ??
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
      const current = await work.wait(reads.getSession(p.sessionID, signal));
      if (
        staged.pending
          ? current.revert?.boundaryID !== witness.boundary ||
            !sameIDs(witness.ids, current.revert?.messageIDs)
          : !!current.revert
      ) throw stale();
      currentWitness();
      signal?.throwIfAborted();
      return await finish();
    } catch (cause) {
      signal?.throwIfAborted();
      if (staged.pending && store.exactCopy(owner, p.sessionID, witness)) {
        return await finish();
      }
      if (store.retire(owner, p.id, false)) {
        while (store.reclaim(owner, p.id)) await work.wait(yieldWork());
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
    execution: preparedLocalExecution(globalScope, summary),
    async handler(ctx, p) {
      const owner = await scope(ctx, p.profile);
      const staged = store.provisional(owner, p.id);
      if (!staged || staged.session !== p.sessionID) throw stale();
      const lease = witnesses.get(witnessKey(owner, p.id));
      function capture() {
        return capturePrepared(
          owner,
          p,
          {
            target: ctx.sessionTarget(p.sessionID),
            signal: ctx.execution?.signal,
            wait: (result) => wait(ctx, result),
          },
          (ordinal) =>
            localWrite(
              ctx,
              (tx) => store.finishCapture(owner, p.id, ordinal, p.drafts, tx),
              summary,
            ),
          lease,
        );
      }
      try {
        return await (staged.pending
          ? captures.track(owner, p.sessionID, staged.boundary, capture)
          : capture());
      } finally {
        lease?.release();
      }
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
      execution: localExecution(globalScope, written),
      async handler(ctx, p) {
        const owner = await scope(ctx, p.profile);
        const result = localWrite(ctx, (tx) => {
          store.retire(owner, p.id, published, tx);
          return null;
        }, written);
        if (!published) witnesses.get(witnessKey(owner, p.id))?.release();
        await reclaim(ctx, owner, p.id);
        return result;
      },
    });
  }

  return async function preservePromptBranch(owner, sessionID, revert, work) {
    const { target, signal } = work;
    const reads = rpc.context.sessionReads.for(target);
    if (!target.harness.capabilities.history || !reads.snapshotMessages) {
      return false;
    }
    const admitted = captures.current(owner, sessionID, revert.boundaryID);
    if (admitted.length) await work.wait(Promise.allSettled(admitted));
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const lease = retainWitness(
      owner,
      id,
      target,
      sessionID,
      revert.messageIDs,
    );
    try {
      return await preserveCurrent(owner, sessionID, revert, work, id, lease);
    } finally {
      lease?.release();
    }
  };

  async function preserveCurrent(
    owner: BranchScope,
    sessionID: string,
    revert: RevertInfo,
    work: BranchCaptureWork,
    id: string,
    lease: ArchiveWitness | undefined,
  ) {
    const { target, signal } = work;
    const reads = rpc.context.sessionReads.for(target);
    const page = await work.wait(reads.snapshotMessages!(sessionID, {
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
    store.begin(owner, {
      id,
      session: sessionID,
      boundary: revert.boundaryID,
      created: Date.now(),
      pending: true,
      witness: JSON.stringify(witness),
    });
    await capturePrepared(
      owner,
      { id, sessionID, drafts: 0 },
      work,
      (ordinal) => store.finishCapture(owner, id, ordinal, 0),
      lease,
    );
    return true;
  }
}
