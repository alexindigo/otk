// SPDX-License-Identifier: LGPL-3.0-only
import { readTranscriptPage } from "@otk/harness";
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
  questionTurnBoundaries,
  QuestionTurnWatch,
  type TranscriptIngress,
  type TranscriptMetadata,
} from "@otk/harness";
import {
  type ContentOp,
  type ContentSession,
  type ContextMessage,
  isAssistantTerminal,
  isRealPrompt,
  type LatestPrompt,
  MAX_MESSAGE_CURSOR_LENGTH,
  type Message,
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  sessionErrorMessage,
  type SessionErrorState,
  type TranscriptInvalidation,
  withHelperProgress,
} from "@otk/protocol";
import type { Messages, NativeMessage } from "./messages.ts";
import type { Info, RawPart, Session } from "./types.ts";
import {
  assistantSettled,
  mapMessage,
  mapPart,
  mapSession,
  mapStreamingShell,
  textCheckpoint,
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
  epoch?: string;
  nativeGeneration: string;
  prompt?: LatestPrompt;
  promptReady?: boolean;
  questionWatch?: QuestionTurnWatch;
}

interface ScalarPage {
  session: string;
  epoch: string;
  turns: readonly string[];
  oldest?: DigestBoundary;
  next?: string;
  cachedBefore?: string;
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
        typeof value.cachedBefore !== "string")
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

function retainedQuestionTurns(rows: readonly NativeMessage[]) {
  return questionTurnBoundaries(
    [...rows].sort((a, b) =>
      a.info.time.created - b.info.time.created ||
      compareID(a.info.id, b.info.id)
    ).flatMap(({ info, parts }) => {
      if (info.role !== "assistant" || info.summary) return [];
      return [questionStep(info, partClocks(parts))];
    }),
  );
}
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
      publication?: TranscriptIngress;
      invalidated?(value: TranscriptInvalidation): void;
      retire?(id?: string): void;
      recovering?(id: string): MessagePage["recovering"];
      scopedRecovery?(id: string): boolean;
      reconciled?(id: string, messageID: string, partID?: string): void;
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
      summaries(
        id: string,
        turns: readonly string[],
      ): Record<
        string,
        import("@otk/protocol").Derived<import("@otk/protocol").UsageSummary>
      >;
      retained?(
        id: string,
        before: { created: number; id: string } | undefined,
        limit: number,
      ): ContextMessage[] | Promise<ContextMessage[]>;
    },
  ) {
    if (options.policy) this.#cache = new MessagePrefetchCache(options.policy);
  }
  #projection(): TranscriptIngress {
    const value = this.options.publication;
    if (!value) throw new Error("Legacy page projection is unavailable");
    return value;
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
      this.options.publication?.release(id);
    }
    if (previous && previous.raw.revert?.messageID !== raw.revert?.messageID) {
      this.invalidate(id);
      this.options.publication?.release(id);
    }
    const current = this.#baselines.get(id);
    if (current) {
      current.raw = raw;
      current.info = undefined;
    } else {
      this.#baselines.set(id, {
        raw,
        epoch: this.options.publication?.replay.clock(id).epoch,
        nativeGeneration: crypto.randomUUID(),
        controller: new AbortController(),
      });
    }
  }
  release(id?: string): void {
    this.#retire(id);
    this.options.publication?.resetClock(id);
  }
  releaseView(id: string): void {
    this.#retire(id, this.options.publication?.replay.retireView(id));
  }
  invalidate(id?: string): void {
    this.#retire(id);
    const value = this.options.publication?.invalidate(id);
    if (value) this.options.invalidated?.(value);
  }
  #retire(id?: string, keepBaseline = false): void {
    this.changed(id);
    this.options.retire?.(id);
    if (keepBaseline) return;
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
    projected = true,
  ): Promise<Baseline> {
    signal.throwIfAborted();
    const existing = this.#baselines.get(id);
    if (existing) return existing;
    let opening = this.#opening.get(id);
    if (!opening) {
      const controller = new AbortController(),
        epoch = projected
          ? this.options.publication?.replay.clock(id).epoch
          : undefined;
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
        if (
          epoch !== undefined &&
          epoch !== this.options.publication?.replay.clock(id).epoch
        ) {
          throw new HarnessError(
            "cursor-stale",
            "Message baseline was retired",
          );
        }
        if (owner.observed) {
          if (owner.observed.revert?.messageID !== raw.revert?.messageID) {
            this.invalidate(id);
            this.options.publication?.release(id);
            throw new HarnessError("cursor-stale", "Message boundary changed");
          }
          if (owner.observed.time.updated >= raw.time.updated) {
            raw = owner.observed;
          }
        }
        const baseline: Baseline = {
          raw,
          epoch,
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
  page(
    id: string,
    before?: string,
    signal = new AbortController().signal,
    publish?: (page: MessagePage) => void,
  ): Promise<MessagePage> {
    return readTranscriptPage(
      this.#projection().replay,
      id,
      signal,
      () => this.#page(id, before, signal, publish),
    );
  }
  readPageFacts(
    id: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<MessagesListResult> {
    return this.#page(id, before, signal, undefined, false, true);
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
    this.#rememberPageScalars(id, owner, facts, page.next);
    return { page: scalarFacts(facts) };
  }

  #rememberPageScalars(
    id: string,
    owner: Baseline,
    metadata: TranscriptMetadata | undefined,
    next?: string,
  ): void {
    owner.prompt = metadata?.prompt;
    owner.promptReady = true;
    if (metadata?.questionTurns?.length) {
      (owner.questionWatch ??= new QuestionTurnWatch()).seed(
        owner.prompt?.id,
        metadata.questionTurns,
      );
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
      return await this.#page(id, before, signal, undefined, true, true);
    }
    ids.decode(id);
    const owner = await this.#read(id, signal, false);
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
    const owner = await this.#read(id, signal, false);
    signal.throwIfAborted();
    owner.controller.signal.throwIfAborted();
    return { session: sessionReadFact(bareSnapshotSession(owner.raw)) };
  }
  snapshot(
    id: string,
    before?: string,
    signal = new AbortController().signal,
    scope?: import("@otk/protocol").MessageSnapshotScope,
  ): Promise<MessagePage> {
    if (scope) return this.#snapshotIDs(id, scope, signal);
    return this.#page(id, before, signal, undefined, true);
  }
  async #snapshotIDs(
    id: string,
    scope: import("@otk/protocol").MessageSnapshotScope,
    signal: AbortSignal,
  ): Promise<MessagePage> {
    ids.decode(id);
    signal.throwIfAborted();
    const owner = await this.#read(id, signal),
      { reader } = this.options,
      { replay } = this.#projection();
    signal = AbortSignal.any([signal, owner.controller.signal]);
    const ownedClock = () => {
      signal.throwIfAborted();
      const clock = replay.clock(id);
      if (
        owner !== this.#baselines.get(id) ||
        (owner.epoch !== undefined && clock.epoch !== owner.epoch)
      ) {
        throw new HarnessError("capture-stale", "Archive epoch changed");
      }
      return clock;
    };
    const from = ownedClock(),
      revisions = replay.revisions(id, scope.messageIDs);
    const items: Message[] = [];
    if (!scope.validate) {
      for (const messageID of scope.messageIDs) {
        signal.throwIfAborted();
        const raw = await reader.get(
          id,
          messageID,
          signal,
          owner.raw.directory,
        );
        items.push(
          await this.options.decorate(
            mapMessage(raw.info, raw.parts),
            raw,
            owner.raw.directory,
            true,
          ),
        );
      }
    }
    signal.throwIfAborted();
    const raw = owner.raw;
    const session = scope.validate || scope.bodyOnly
      ? bareSnapshotSession(raw)
      : await this.options.info(raw, signal);
    const clock = ownedClock();
    const turns = [
      ...new Set(
        items.map((m) => m.role === "assistant" ? m.replyTo ?? m.id : m.id),
      ),
    ];
    const summaries = scope.bodyOnly ? {} : this.options.summaries(id, turns);
    return {
      sessionID: id,
      session,
      items,
      from,
      clock,
      revisions: scope.validate
        ? replay.revisions(id, scope.messageIDs)
        : revisions,
      version: replay.version(id),
      older: null,
      catchup: [],
      helpers: {},
      recovering: [],
      turns: Object.fromEntries(
        turns.map((
          turnID,
        ) => [turnID, {
          boundary: { turnID, complete: true },
          summary: summaries[turnID],
        }]),
      ),
    };
  }
  #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal | undefined,
    publish?: (page: MessagePage) => void,
    snapshot?: boolean,
  ): Promise<MessagePage>;
  #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal | undefined,
    publish: undefined,
    snapshot: boolean,
    factsOnly: true,
  ): Promise<MessagesListResult>;
  async #page(
    id: string,
    before?: string,
    signal = new AbortController().signal,
    publish?: (page: MessagePage) => void,
    snapshot = false,
    factsOnly = false,
  ): Promise<MessagePage | MessagesListResult> {
    ids.decode(id);
    signal.throwIfAborted();
    this.options.requested?.();
    const { reader } = this.options;
    const projected = factsOnly ? undefined : this.#projection();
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
        (!factsOnly && baseline.epoch !== undefined &&
          baseline.epoch !== projected?.replay.clock(id).epoch) ||
        token.cutoff !== (baseline.raw.revert?.messageID ?? null))
    ) {
      throw new HarnessError(
        "cursor-stale",
        "Messages changed. Refresh messages before continuing.",
      );
    }
    const capture = projected?.replay.capture(id);
    try {
      baseline ??= await this.#read(id, signal, !factsOnly);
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
            if (
              projected && !snapshot && raw.info.role === "assistant" &&
              assistantSettled(raw.info)
            ) {
              projected.replyEnded(id, raw.info.id);
              this.options.reconciled?.(id, raw.info.id);
            }
            return this.options.decorate(
              mapMessage(raw.info, raw.parts, undefined, (part) => {
                if (snapshot || !isStreamingText(raw.info, part)) {
                  return mapPart(part);
                }
                const ended = part.time?.end !== undefined;
                if (factsOnly && !ended) {
                  const checkpoint = this.options.openText?.(
                    id,
                    raw.info.id,
                    part.id,
                  );
                  if (checkpoint !== undefined) {
                    liveText.set(part, checkpoint);
                    return mapStreamingShell(part);
                  }
                }
                if (!projected) return mapPart(part);
                if (ended) {
                  this.options.reconciled?.(id, raw.info.id, part.id);
                  return projected.observePart(
                    id,
                    raw.info.id,
                    mapStreamingShell(part),
                    () => textCheckpoint(part),
                    true,
                  );
                }
                return projected.observePart(
                  id,
                  raw.info.id,
                  mapStreamingShell(part),
                  () => textCheckpoint(part),
                );
              }),
              raw,
              owner.raw.directory,
              snapshot || factsOnly,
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
        .sort((a, b) =>
          a.time.created - b.time.created || compareID(a.id, b.id)
        );
      const hasRetainedContinuation = candidates.length > MESSAGE_PAGE_SIZE;
      const selected = candidates.slice(-MESSAGE_PAGE_SIZE);
      const selectedIDs = new Set(selected.map((message) => message.id));
      items = selected;
      const turns = [
        ...new Set(
          items.filter((m) => m.role === "assistant").map((m) =>
            m.role === "assistant" ? m.replyTo ?? m.id : m.id
          ),
        ),
      ];
      const oldest = oldestBoundary(page.items);
      const acquireMetadata = async (invalidated = false) => {
        if (cached?.metadata && !invalidated) return;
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
      const deferScalars = factsOnly && !snapshot && !!this.options.metadata;
      if (!publish && !deferScalars) await acquireMetadata();
      const session = snapshot
        ? mapSession(owner.raw)
        : await this.#info(owner);
      signal.throwIfAborted();
      if (
        owner !== this.#baselines.get(id) ||
        (capture !== undefined &&
          capture.from.epoch !== projected?.replay.clock(id).epoch)
      ) throw new HarnessError("cursor-stale", "Message baseline was replaced");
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
      if (factsOnly) {
        const nativeRows = new Map(page.items.map(function byID(row) {
          return [row.info.id, row] as const;
        }));
        if (!snapshot && !deferScalars) {
          this.#rememberPageScalars(id, owner, metadata, page.next);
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
              } satisfies ScalarPage,
            ),
          }),
        };
      }
      if (!capture || !projected) {
        throw new Error("Missing transcript publication capture");
      }
      const publication = projected, { replay } = projected;
      if (snapshot) {
        const sealed = capture.seal();
        if (sealed.clock.seq !== capture.from.seq) {
          throw new HarnessError(
            "capture-stale",
            "History changed during archive capture",
          );
        }
        const summaries = this.options.summaries(id, turns);
        const questionTurns = metadata?.questionTurns ??
          retainedQuestionTurns(page.items);
        return {
          sessionID: id,
          version: replay.version(id),
          from: capture.from,
          clock: sealed.clock,
          session,
          items,
          older,
          helpers: {},
          recovering: [],
          catchup: [],
          ...(questionTurns.length ? { questionTurns } : {}),
          turns: Object.fromEntries(turns.map((turnID) => [turnID, {
            summary: summaries[turnID],
            boundary: metadata?.boundaries.find((b) => b.turnID === turnID) ??
              { turnID, complete: false },
          }])),
        };
      }
      publication.checkpoint(id);
      items = items.map((message) => publication.overlay(message));
      const sealed = capture.seal();
      const recovering: MessagePage["recovering"] =
        this.options.recovering?.(id) ?? [];
      // Fine keys lost to overflow are replaced by one scoped intent. A page
      // reconciles visible HTTP bodies, without claiming they seed native deltas.
      if (this.options.scopedRecovery?.(id)) {
        items = items.map((message) => {
          if (
            message.role !== "assistant" || isAssistantTerminal(message)
          ) return message;
          return {
            ...message,
            parts: message.parts.map((part) => {
              if (
                (part.kind !== "text" && part.kind !== "reasoning") ||
                publication.part(id, message.id, part.id)?.stream?.mode ===
                  "appendable"
              ) return part;
              const stream = part.stream ?? publication.replacement(id);
              recovering.push({
                messageID: message.id,
                partID: part.id,
                generation: stream.generation,
              });
              return { ...part, stream };
            }),
          };
        });
      }
      const catchup = publication.pageCatchup(sealed.events, recovering);
      let selectionChanged = false;
      for (const { event } of catchup) {
        items = overlay(items, event);
        if (
          event.op === "message.upsert" && event.message.role === "user" &&
          this.options.metadata
        ) {
          // A content header is not the worker's latest selection authority:
          // native handoffs can carry that selection under another identity.
          selectionChanged = true;
        }
        if (
          event.op === "message.upsert" && event.message.role === "user" &&
          !this.options.metadata &&
          (!metadata?.prompt || event.message.id >= metadata.prompt.id)
        ) {
          metadata = {
            ...metadata,
            boundaries: metadata?.boundaries ?? [],
            prompt: prompt(event.message),
          };
        }
        if (
          event.op === "message.remove" &&
          event.messageID === metadata?.prompt?.id
        ) {
          throw new HarnessError(
            "capture-stale",
            "Latest prompt changed during page capture",
          );
        }
      }
      if (!publish && selectionChanged) {
        await acquireMetadata(true);
        signal.throwIfAborted();
        if (
          owner !== this.#baselines.get(id) ||
          capture.from.epoch !== replay.clock(id).epoch
        ) {
          throw new HarnessError(
            "cursor-stale",
            "Message baseline was replaced",
          );
        }
      }
      owner.prompt = metadata?.prompt;
      // Catchup-created messages are not historical collection items. Their
      // complete operations travel separately and are installed atomically.
      const covered = selectedIDs;
      items = items.filter((m) => covered.has(m.id));
      const helpers: MessagePage["helpers"] = {};
      for (const m of items) {
        for (const part of m.parts) {
          if (part.kind === "tool" && part.call.childSessionID) {
            helpers[part.call.childSessionID] =
              part.call.tool === "task" && part.call.progress
                ? part.call.progress
                : {
                  state: "digesting",
                  revision: 0,
                  progress: { state: "pending" },
                };
          }
        }
      }
      const summaries = this.options.summaries(id, turns);
      const result: MessagePage = {
        sessionID: id,
        version: replay.version(id),
        from: capture.from,
        clock: sealed.clock,
        session,
        items,
        older,
        prompt: metadata?.prompt,
        catchup,
        helpers,
        recovering,
        ...(metadata?.questionTurns?.length
          ? { questionTurns: metadata.questionTurns }
          : {}),
        turns: Object.fromEntries(
          turns.map((
            turnID,
          ) => [turnID, {
            summary: summaries[turnID],
            boundary: metadata?.boundaries.find((b) => b.turnID === turnID) ??
              { turnID, complete: false },
          }]),
        ),
      };
      if (publish) {
        signal.throwIfAborted();
        publish(result);
        await acquireMetadata(selectionChanged);
        signal.throwIfAborted();
        if (
          owner !== this.#baselines.get(id) ||
          capture.from.epoch !== replay.clock(id).epoch
        ) {
          throw new HarnessError(
            "cursor-stale",
            "Message baseline was replaced",
          );
        }
        result.prompt = metadata?.prompt;
        if (metadata?.questionTurns?.length) {
          result.questionTurns = metadata.questionTurns;
        }
        for (const [turnID, turn] of Object.entries(result.turns)) {
          turn.boundary = metadata?.boundaries.find((b) =>
            b.turnID === turnID
          ) ?? turn.boundary;
        }
      }
      owner.prompt = result.prompt;
      if (result.questionTurns?.length) {
        (owner.questionWatch ??= new QuestionTurnWatch()).seed(
          result.prompt?.id,
          result.questionTurns,
        );
      }
      owner.promptReady = true;
      this.#next(id, owner, page.next);
      return result;
    } finally {
      capture?.release();
    }
  }
}
/** Apply only full identity replacements; source suffixes never enter here. */
function overlay(items: Message[], event: ContentOp): Message[] {
  if (event.op === "message.remove") {
    return items.filter((m) => m.id !== event.messageID);
  }
  if (event.op === "message.upsert") {
    const previous = items.find((m) => m.id === event.message.id);
    if (
      previous?.role === "assistant" && isAssistantTerminal(previous) &&
      event.message.role === "assistant" &&
      !isAssistantTerminal(event.message) && !event.restart
    ) return items;
    const value = {
      ...event.message,
      parts: event.message.parts.length
        ? event.message.parts
        : previous?.parts ?? [],
    };
    return [...items.filter((m) => m.id !== value.id), value].sort((a, b) =>
      a.time.created - b.time.created || compareID(a.id, b.id)
    );
  }
  if (event.op === "task.progress") {
    return items.map((message) =>
      message.id !== event.messageID ? message : {
        ...message,
        parts: message.parts.map((part) =>
          part.id === event.partID
            ? withHelperProgress(part, event.childSessionID, event.summary)
            : part
        ),
      }
    );
  }
  if (event.op !== "part.upsert" && event.op !== "part.remove") return items;
  return items.map((message) => {
    if (message.id !== event.messageID) return message;
    if (event.op === "part.remove") {
      return {
        ...message,
        parts: message.parts.filter((p) => p.id !== event.partID),
      };
    }
    if (
      message.role === "assistant" && isAssistantTerminal(message) &&
      (event.part.kind === "text" || event.part.kind === "reasoning") &&
      event.part.stream
    ) return message;
    const parts = message.parts.filter((p) => p.id !== event.part.id);
    parts.push(event.part);
    return { ...message, parts };
  });
}
