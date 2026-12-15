// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  MessagePageFacts,
  MessagesListResult,
  MessagesScalarsInput,
  MessagesScalarsResult,
  MessagesSnapshotInput,
  MessagesSnapshotResult,
  SessionGetResult,
} from "@otk/contract";
import { NATIVE_SCAN_ROWS } from "./messages.ts";
import {
  type DigestBoundary,
  HarnessError,
  QuestionTurnWatch,
  type TranscriptMetadata,
} from "@otk/harness";
import {
  type ContentSession,
  type ContextMessage,
  isRealPrompt,
  type LatestPrompt,
  MAX_MESSAGE_CURSOR_LENGTH,
  type Message,
  MESSAGE_PAGE_SIZE,
  sessionErrorMessage,
  type SessionErrorState,
} from "@otk/protocol";
import type { Messages, NativeMessage } from "./messages.ts";
import type { Info, RawPart, Session } from "./types.ts";
import {
  assistantSettled,
  mapMessage,
  mapPart,
  mapSession,
  mapStreamingShell,
} from "./map.ts";
import { partClocks, questionStep } from "./turn-timing.ts";
import { sessionReadFact } from "./report-facts.ts";
import { transcriptMessageFact } from "./transcript-facts.ts";
import { isPrompt } from "./records.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import {
  MessagePrefetchCache,
  type PrefetchInput,
  type PrefetchPage,
} from "./message-prefetch.ts";

interface Cursor {
  v: 1;
  session: string;
  epoch: string;
  cutoff: string | null;
  native: string;
  retained?: { created: number; id: string };
  reuse?: boolean;
  snapshot?: true;
}
interface Baseline {
  raw: Session;
  controller: AbortController;
  info?: Promise<ContentSession>;
  nativeGeneration: string;
  prompt?: LatestPrompt;
  promptReady?: boolean;
  questionWatch?: QuestionTurnWatch;
  scalarSequence?: number;
  scalarCommitted?: number;
}

interface ScalarPage {
  session: string;
  epoch: string;
  turns: readonly string[];
  oldest?: DigestBoundary;
  next?: string;
  cachedBefore?: string;
  order?: number;
}

function decodeScalarPage(witness: string): ScalarPage {
  try {
    const value = JSON.parse(witness);
    if (
      !value || typeof value.session !== "string" ||
      typeof value.epoch !== "string" || !Array.isArray(value.turns) ||
      value.turns.some((id: unknown) => typeof id !== "string") ||
      (value.oldest !== undefined &&
        (!value.oldest || typeof value.oldest.messageID !== "string" ||
          !Number.isFinite(value.oldest.created))) ||
      (value.next !== undefined && typeof value.next !== "string") ||
      (value.cachedBefore !== undefined &&
        typeof value.cachedBefore !== "string") ||
      (value.order !== undefined &&
        (!Number.isSafeInteger(value.order) || value.order < 0))
    ) throw new Error("Invalid scalar page");
    return value;
  } catch {
    throw new HarnessError("params", "This scalar page witness is not valid.");
  }
}

function oldestBoundary(
  rows: readonly NativeMessage[],
): DigestBoundary | undefined {
  const oldest = rows.reduce<NativeMessage | undefined>(
    (oldest, row) =>
      !oldest || row.info.time.created < oldest.info.time.created ||
        row.info.time.created === oldest.info.time.created &&
          row.info.id < oldest.info.id
        ? row
        : oldest,
    undefined,
  );
  return oldest &&
    { messageID: oldest.info.id, created: oldest.info.time.created };
}

function scalarFacts(metadata?: TranscriptMetadata): MessagePageFacts {
  const prompt = metadata?.prompt;
  return {
    activePrompt: prompt && {
      messageID: prompt.id,
      agent: prompt.agent,
      model: prompt.model,
      variant: prompt.variant,
    },
    replyRanges: metadata?.boundaries.length ? metadata.boundaries : undefined,
    questionSteps: metadata?.questionSteps,
  };
}

function scopedReplyRanges(
  items: readonly MessageFact[],
): MessagePageFacts["replyRanges"] {
  const turns = new Set(items.map(function turn(message) {
    return message.role === "assistant"
      ? message.replyTo ?? message.id
      : message.id;
  }));
  return Array.from(turns, function complete(turnID) {
    return { turnID, complete: true };
  });
}

function isStreamingText(info: Info, part: RawPart): boolean {
  return info.role === "assistant" && !info.summary &&
    !assistantSettled(info) &&
    !part.synthetic && (part.type === "text" || part.type === "reasoning") &&
    part.time?.start !== undefined;
}

function encode(value: Cursor): string {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}
/** Match retained key encoding, never locale-dependent identifier collation. */
const compareID = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function decode(token: string): Cursor {
  try {
    if (
      !token.length || token.length > MAX_MESSAGE_CURSOR_LENGTH ||
      !/^[\w-]+$/.test(token)
    ) throw new Error();
    const value = JSON.parse(
      atob(token.replaceAll("-", "+").replaceAll("_", "/")),
    );
    if (
      Object.keys(value).some((key) =>
        ![
          "v",
          "session",
          "epoch",
          "cutoff",
          "native",
          "retained",
          "reuse",
          "snapshot",
        ]
          .includes(key)
      ) ||
      value.v !== 1 || typeof value.session !== "string" ||
      typeof value.epoch !== "string" || typeof value.native !== "string" ||
      (!value.native && !value.retained) ||
      (value.snapshot !== undefined && value.snapshot !== true) ||
      (value.retained !== undefined &&
        (!Number.isFinite(value.retained.created) ||
          typeof value.retained.id !== "string")) ||
      (value.cutoff !== null && typeof value.cutoff !== "string")
    ) throw new Error();
    return value;
  } catch {
    throw new HarnessError(
      "params",
      "This message continuation is not valid.",
    );
  }
}
function prompt(message: Message | undefined): LatestPrompt | undefined {
  if (!message || !isRealPrompt(message)) return;
  return {
    id: message.id,
    agent: message.agent,
    model: message.model,
    variant: message.variant,
  };
}

function bareSnapshotSession(raw: Session): ContentSession {
  return {
    ...mapSession(raw),
    ...(raw.revert && {
      revert: {
        boundaryID: raw.revert.messageID,
        messageIDs: [],
        files: [],
      },
    }),
  };
}

/** Exact continuation, raw session/cutoff and event-aligned page authority. */
export class Transcript {
  #cache?: MessagePrefetchCache;
  #prefetch = new Map<
    string,
    { session: string; controller: AbortController }
  >();
  #baselines = new Map<string, Baseline>();
  #generations = new Map<string, number>();
  #generation = 0;
  #generationSerial = 0;
  #opening = new Map<
    string,
    {
      controller: AbortController;
      promise: Promise<Baseline>;
      users: number;
      settled: boolean;
      observed?: Session;
    }
  >();
  constructor(
    readonly options: {
      retire?(id?: string): void;
      reader: Messages;
      openText?(id: string, message: string, part: string): string | undefined;
      requested?(): void;
      policy?: { prefetchms: number; prefetchbytes: number };
      prefetch?(
        input: PrefetchInput,
        signal: AbortSignal,
      ): Promise<PrefetchPage>;
      raw(id: string, signal?: AbortSignal): Promise<Session>;
      info(raw: Session, signal?: AbortSignal): Promise<ContentSession>;
      /** Current observations are not cached with the native/revert baseline. */
      errorState?(id: string): SessionErrorState;
      metadata?(
        id: string,
        turns: readonly string[],
        signal: AbortSignal,
        cutoff?: string,
        boundary?: DigestBoundary,
      ): Promise<TranscriptMetadata>;
      decorate(
        message: Message,
        raw: NativeMessage,
        directory: string,
        snapshot?: boolean,
      ): Message | Promise<Message>;
      retained?(
        id: string,
        before: { created: number; id: string } | undefined,
        limit: number,
      ): ContextMessage[] | Promise<ContextMessage[]>;
    },
  ) {
    if (options.policy) this.#cache = new MessagePrefetchCache(options.policy);
  }
  questionEdge(
    id: string,
    parent: string | undefined,
    question = false,
  ): boolean {
    const baseline = this.#baselines.get(id);
    if (!baseline) return false;
    return (baseline.questionWatch ??= new QuestionTurnWatch()).edge(
      parent,
      question,
    );
  }
  async #info(baseline: Baseline): Promise<ContentSession> {
    const info = await (baseline.info ??= this.options.info(
      baseline.raw,
      baseline.controller.signal,
    ));
    const errorState = this.options.errorState?.(info.id);
    return errorState
      ? { ...info, errorState, error: sessionErrorMessage(errorState) }
      : info;
  }
  /** Mutations retire cached payloads without replacing the body epoch. */
  changed(id?: string): void {
    this.#cache?.clear(id);
    for (const [key, work] of this.#prefetch) {
      if (id !== undefined && work.session !== id) continue;
      this.#prefetch.delete(key);
      work.controller.abort();
    }
  }
  #key(id: string, baseline: Baseline, before: string): string {
    return JSON.stringify([
      id,
      baseline.nativeGeneration,
      baseline.raw.revert?.messageID ?? null,
      before,
      MESSAGE_PAGE_SIZE,
    ]);
  }
  #next(id: string, baseline: Baseline, before?: string): void {
    if (!before || !this.#cache || !this.options.prefetch) return;
    const key = this.#key(id, baseline, before);
    if (this.#cache.get(key) || this.#prefetch.has(key)) return;
    const work = { session: id, controller: new AbortController() };
    this.#prefetch.set(key, work);
    void this.options.prefetch({
      sessionID: id,
      directory: baseline.raw.directory,
      before,
      limit: MESSAGE_PAGE_SIZE,
      cutoff: baseline.raw.revert?.messageID,
    }, work.controller.signal).then((value) => {
      if (
        this.#prefetch.get(key) !== work ||
        baseline !== this.#baselines.get(id) ||
        key !== this.#key(id, baseline, before)
      ) return;
      this.#cache!.put(id, key, {
        ...value,
        metadata: value.metadata ?? { boundaries: [], prompt: baseline.prompt },
      });
    }).catch(() => {
      // Speculation has no requested result; a miss retains ordinary read errors.
    }).finally(() => {
      if (this.#prefetch.get(key) === work) this.#prefetch.delete(key);
    });
  }
  observe(raw: Session): void {
    const id = ids.encode(raw.id), previous = this.#baselines.get(id);
    this.changed(id);
    const opening = this.#opening.get(id);
    if (!previous && !opening) return;
    if (!previous && opening) {
      // An update is not a body boundary. Keep the newest event metadata with
      // the acquisition owner; compare its cutoff when the raw read settles.
      if (
        !opening.observed ||
        opening.observed.revert?.messageID === raw.revert?.messageID
      ) {
        opening.observed = raw;
        return;
      }
      this.invalidate(id);
    }
    if (previous && previous.raw.revert?.messageID !== raw.revert?.messageID) {
      this.invalidate(id);
    }
    const current = this.#baselines.get(id);
    if (current) {
      current.raw = raw;
      current.info = undefined;
    } else {
      this.#baselines.set(id, {
        raw,
        nativeGeneration: crypto.randomUUID(),
        controller: new AbortController(),
      });
    }
  }
  release(id?: string): void {
    this.#retire(id);
  }
  invalidate(id?: string): void {
    this.#retire(id);
  }
  #retire(id?: string): void {
    this.changed(id);
    this.options.retire?.(id);
    if (id === undefined) {
      this.#generation = ++this.#generationSerial;
      this.#generations.clear();
    } else this.#generations.set(id, ++this.#generationSerial);
    for (const [key, opening] of this.#opening) {
      if (id !== undefined && key !== id) continue;
      this.#opening.delete(key);
      opening.controller.abort(
        new HarnessError("cursor-stale", "Message baseline was retired"),
      );
    }
    for (const [key, baseline] of this.#baselines) {
      if (id === undefined || id === key) baseline.controller.abort();
    }
    if (id === undefined) this.#baselines.clear();
    else this.#baselines.delete(id);
  }
  #identity(id: string): number {
    return this.#generations.get(id) ?? this.#generation;
  }
  async #read(
    id: string,
    signal: AbortSignal,
  ): Promise<Baseline> {
    signal.throwIfAborted();
    const existing = this.#baselines.get(id);
    if (existing) return existing;
    let opening = this.#opening.get(id);
    if (!opening) {
      const controller = new AbortController();
      const owner = {
        controller,
        users: 0,
        settled: false,
        observed: undefined as Session | undefined,
        promise: Promise.resolve(undefined as unknown as Baseline),
      };
      this.#opening.set(id, owner);
      owner.promise = Promise.resolve().then(() =>
        this.options.raw(id, controller.signal)
      ).then((raw) => {
        controller.signal.throwIfAborted();
        if (ids.encode(raw.id) !== id) {
          throw new HarnessError("session", "Session identity mismatch");
        }
        if (owner.observed) {
          if (owner.observed.revert?.messageID !== raw.revert?.messageID) {
            this.invalidate(id);
            throw new HarnessError("cursor-stale", "Message boundary changed");
          }
          if (owner.observed.time.updated >= raw.time.updated) {
            raw = owner.observed;
          }
        }
        const baseline: Baseline = {
          raw,
          controller,
          nativeGeneration: crypto.randomUUID(),
        };
        this.#baselines.set(id, baseline);
        return baseline;
      }).finally(() => {
        owner.settled = true;
        if (this.#opening.get(id) === owner) this.#opening.delete(id);
      });
      opening = owner;
    }
    const owner = opening;
    owner.users++;
    const combined = AbortSignal.any([signal, owner.controller.signal]);
    const result = Promise.withResolvers<Baseline>();
    const cancel = () => result.reject(combined.reason);
    combined.addEventListener("abort", cancel, { once: true });
    if (combined.aborted) cancel();
    void owner.promise.then(result.resolve, result.reject);
    try {
      return await result.promise;
    } finally {
      combined.removeEventListener("abort", cancel);
      if (--owner.users === 0 && !owner.settled) {
        if (this.#opening.get(id) === owner) this.#opening.delete(id);
        owner.controller.abort();
      }
    }
  }
  async session(id: string, signal?: AbortSignal): Promise<ContentSession> {
    ids.decode(id);
    this.options.requested?.();
    // Point metadata has an independent caller lifetime. Body retirement must
    // fence its old response, not turn an accepted revert/restore into failure.
    while (true) {
      signal?.throwIfAborted();
      const generation = this.#identity(id);
      try {
        let baseline: Baseline;
        const previous = this.#baselines.get(id);
        if (!previous || this.#opening.has(id)) {
          baseline = await this.#read(
            id,
            signal ?? new AbortController().signal,
          );
        } else {
          const raw = await this.options.raw(id, signal);
          signal?.throwIfAborted();
          if (generation !== this.#identity(id)) {
            const current = this.#baselines.get(id);
            if (!current) continue;
            baseline = current;
          } else {
            this.observe(raw);
            baseline = this.#baselines.get(id)!;
          }
        }
        const result = await this.#info(baseline);
        signal?.throwIfAborted();
        if (baseline !== this.#baselines.get(id)) continue;
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (generation !== this.#identity(id)) continue;
        throw error;
      }
    }
  }
  readPageFacts(
    id: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<MessagesListResult> {
    return this.#page(id, before, signal);
  }

  async readPageScalars(
    { id, witness }: MessagesScalarsInput,
    signal: AbortSignal,
  ): Promise<MessagesScalarsResult> {
    signal.throwIfAborted();
    const page = decodeScalarPage(witness);
    const owner = this.#baselines.get(id);
    if (
      page.session !== id || !owner || page.epoch !== owner.nativeGeneration
    ) {
      throw new HarnessError("cursor-stale", "Message baseline was replaced");
    }
    const metadata = this.options.metadata;
    if (!metadata) return {};
    const owned = AbortSignal.any([signal, owner.controller.signal]);
    const order = page.order ??
      (owner.scalarSequence = (owner.scalarSequence ?? 0) + 1);
    const cached = page.cachedBefore === undefined
      ? undefined
      : this.#cache?.get(this.#key(id, owner, page.cachedBefore))?.metadata;
    const facts = cached ?? await metadata(
      id,
      page.turns,
      owned,
      owner.raw.revert?.messageID,
      page.oldest,
    );
    owned.throwIfAborted();
    this.#rememberPageScalars(id, owner, facts, page.next, order);
    return { page: scalarFacts(facts) };
  }

  #rememberPageScalars(
    id: string,
    owner: Baseline,
    metadata: TranscriptMetadata | undefined,
    next: string | undefined,
    order: number,
  ): void {
    if (order >= (owner.scalarCommitted ?? 0)) {
      owner.scalarCommitted = order;
      owner.prompt = metadata?.prompt;
      owner.promptReady = true;
      if (metadata?.questionTurns?.length) {
        (owner.questionWatch ??= new QuestionTurnWatch()).seed(
          owner.prompt?.id,
          metadata.questionTurns,
        );
      }
    }
    this.#next(id, owner, next);
  }

  async readSnapshotFacts(
    id: string,
    before: string | undefined,
    scope: MessagesSnapshotInput["scope"],
    signal: AbortSignal,
  ): Promise<MessagesSnapshotResult> {
    if (!scope) {
      return await this.#page(id, before, signal, true);
    }
    ids.decode(id);
    const owner = await this.#read(id, signal);
    const owned = AbortSignal.any([signal, owner.controller.signal]);
    owned.throwIfAborted();
    const items = [];
    for (const messageID of scope.messageIDs) {
      const raw = await this.options.reader.get(
        id,
        messageID,
        owned,
        owner.raw.directory,
      );
      owned.throwIfAborted();
      items.push(
        transcriptMessageFact(mapMessage(raw.info, raw.parts), raw.parts),
      );
    }
    const session = scope.bodyOnly
      ? bareSnapshotSession(owner.raw)
      : await this.#info(owner);
    owned.throwIfAborted();
    return {
      items,
      page: {
        session: sessionReadFact(session),
        replyRanges: scopedReplyRanges(items),
      },
    };
  }
  async readSnapshotMetadata(
    id: string,
    signal: AbortSignal,
  ): Promise<SessionGetResult> {
    ids.decode(id);
    const owner = await this.#read(id, signal);
    signal.throwIfAborted();
    owner.controller.signal.throwIfAborted();
    return { session: sessionReadFact(bareSnapshotSession(owner.raw)) };
  }
  async #page(
    id: string,
    before?: string,
    signal = new AbortController().signal,
    snapshot = false,
  ): Promise<MessagesListResult> {
    ids.decode(id);
    signal.throwIfAborted();
    this.options.requested?.();
    const { reader } = this.options;
    const token = before === undefined ? undefined : decode(before);
    if (token && (!!token.snapshot !== snapshot || token.session !== id)) {
      throw new HarnessError(
        "params",
        "This continuation belongs to another transcript.",
      );
    }
    let baseline = this.#baselines.get(id);
    if (
      token &&
      (!baseline ||
        token.epoch !== baseline.nativeGeneration ||
        token.cutoff !== (baseline.raw.revert?.messageID ?? null))
    ) {
      throw new HarnessError(
        "cursor-stale",
        "Messages changed. Refresh messages before continuing.",
      );
    }
    baseline ??= await this.#read(id, signal);
    const owner = baseline;
    signal = AbortSignal.any([signal, owner.controller.signal]);
    const boundary = owner.raw.revert?.messageID;
    const cutoff = snapshot ? undefined : boundary;
    let native = token?.native || undefined;
    let upper = token?.retained;
    let metadata: TranscriptMetadata | undefined;
    if (!token && cutoff) {
      metadata = await this.options.metadata?.(id, [], signal, cutoff);
      const created = metadata?.cutoffCreated ??
        (await reader.get(id, cutoff, signal, owner.raw.directory)).info.time
          .created;
      native = reader.cursor(cutoff, created);
      upper = { created, id: cutoff };
    }
    const cached = !snapshot && native
      ? this.#cache?.get(this.#key(id, owner, native))
      : undefined;
    // A requested miss cancels only speculative ownership, never another caller.
    if (!snapshot && !cached && native) {
      const key = this.#key(id, owner, native),
        work = this.#prefetch.get(key);
      if (work) {
        this.#prefetch.delete(key);
        work.controller.abort();
      }
    }
    metadata = cached?.metadata ?? metadata;
    const page = cached?.page ?? await reader.page(
      id,
      MESSAGE_PAGE_SIZE,
      native,
      owner.raw.directory,
      signal,
    );
    signal.throwIfAborted();
    const liveText = new Map<RawPart, string>();
    let items = await Promise.all(
      page.items.filter(({ info }) => !cutoff || info.id < cutoff).map(
        (raw) => {
          return this.options.decorate(
            mapMessage(raw.info, raw.parts, undefined, (part) => {
              if (snapshot || !isStreamingText(raw.info, part)) {
                return mapPart(part);
              }
              const checkpoint = part.time?.end === undefined
                ? this.options.openText?.(id, raw.info.id, part.id)
                : undefined;
              if (checkpoint === undefined) return mapPart(part);
              liveText.set(part, checkpoint);
              return mapStreamingShell(part);
            }),
            raw,
            owner.raw.directory,
            true,
          );
        },
      ),
    );
    const nativePrompt = snapshot ? undefined : items.findLast(isRealPrompt);
    const retention =
      await this.options.retained?.(id, upper, MESSAGE_PAGE_SIZE + 1) ?? [];
    const compareEdge = (
      message: Message,
      edge: { created: number; id: string },
    ) =>
      message.time.created - edge.created ||
      compareID(message.id, edge.id);
    const lower = page.items.length && page.next
      ? page.items.reduce((a, b) =>
        (a.info.time.created - b.info.time.created ||
            compareID(a.info.id, b.info.id)) < 0
          ? a
          : b
      ).info
      : undefined;
    const candidates = [
      ...items.filter((message) =>
        !token?.reuse || !upper || compareEdge(message, upper) < 0
      ),
      ...retention.filter((
        message,
      ) => (!lower ||
        compareEdge(message, { created: lower.time.created, id: lower.id }) >=
          0)
      ),
    ]
      .sort((a, b) => a.time.created - b.time.created || compareID(a.id, b.id));
    const hasRetainedContinuation = candidates.length > MESSAGE_PAGE_SIZE;
    const selected = candidates.slice(-MESSAGE_PAGE_SIZE);
    items = selected;
    const turns = [
      ...new Set(
        items.filter((m) => m.role === "assistant").map((m) =>
          m.role === "assistant" ? m.replyTo ?? m.id : m.id
        ),
      ),
    ];
    const oldest = oldestBoundary(page.items);
    const acquireMetadata = async () => {
      if (cached?.metadata) return;
      if (this.options.metadata) {
        metadata = await this.options.metadata(
          id,
          turns,
          signal,
          cutoff,
          oldest,
        );
      } else if (snapshot) {
        metadata = { boundaries: [] };
      } else if (token && owner.promptReady) {
        metadata = { boundaries: [], prompt: owner.prompt };
      } else {
        const latest = nativePrompt;
        metadata = { boundaries: [], prompt: prompt(latest) };
        // A standalone adapter has no worker: bounded native pages retain only
        // the latest user's scalar header, never another transcript collection.
        let continuation = page.next;
        while (!latest && continuation) {
          const scan = await reader.page(
            id,
            NATIVE_SCAN_ROWS,
            continuation,
            owner.raw.directory,
            signal,
          );
          const row = scan.items.findLast(({ info, parts }) =>
            isPrompt(info, parts) && (!cutoff || info.id < cutoff)
          );
          if (row) {
            metadata.prompt = prompt(mapMessage(row.info, row.parts));
            break;
          }
          continuation = scan.next;
        }
      }
    };
    // A complete clocked body page can paint while scalar coverage advances.
    // Standalone callers retain their single fully coordinated response.
    const deferScalars = !snapshot && !!this.options.metadata;
    const scalarOrder = owner.scalarSequence = (owner.scalarSequence ?? 0) + 1;
    if (!deferScalars) await acquireMetadata();
    const session = snapshot ? mapSession(owner.raw) : await this.#info(owner);
    signal.throwIfAborted();
    if (owner !== this.#baselines.get(id)) {
      throw new HarnessError("cursor-stale", "Message baseline was replaced");
    }
    const older = hasRetainedContinuation
      ? encode({
        v: 1,
        session: id,
        epoch: owner.nativeGeneration,
        cutoff: boundary ?? null,
        native: native ?? "",
        reuse: true,
        retained: { created: selected[0].time.created, id: selected[0].id },
        ...(snapshot ? { snapshot: true as const } : {}),
      })
      : page.next
      ? encode({
        v: 1,
        session: id,
        epoch: owner.nativeGeneration,
        cutoff: boundary ?? null,
        native: page.next,
        ...(lower
          ? { retained: { created: lower.time.created, id: lower.id } }
          : {}),
        ...(snapshot ? { snapshot: true as const } : {}),
      })
      : null;
    const nativeRows = new Map(page.items.map(function byID(row) {
      return [row.info.id, row] as const;
    }));
    if (!snapshot && !deferScalars) {
      this.#rememberPageScalars(id, owner, metadata, page.next, scalarOrder);
    }
    return {
      items: items.map(function facts(message) {
        const raw = nativeRows.get(message.id);
        return transcriptMessageFact(
          message,
          raw?.parts,
          raw?.info.role === "assistant" && !raw.info.summary
            ? questionStep(raw.info, partClocks(raw.parts))
            : undefined,
          liveText,
        );
      }),
      older: older ?? undefined,
      page: {
        ...scalarFacts(metadata),
        session: sessionReadFact(session),
        ...(snapshot && { activePrompt: undefined }),
      },
      ...(deferScalars && {
        scalarWitness: JSON.stringify(
          {
            session: id,
            epoch: owner.nativeGeneration,
            turns,
            oldest,
            next: page.next,
            cachedBefore: cached?.metadata ? native : undefined,
            order: scalarOrder,
          } satisfies ScalarPage,
        ),
      }),
    };
  }
}
