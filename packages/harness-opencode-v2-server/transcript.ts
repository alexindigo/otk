// SPDX-License-Identifier: LGPL-3.0-only
import { isAssistantTerminal, isRealPrompt } from "./native-message-state.ts";
import type { PublicFailureFact as PublicFailure } from "@otk/contract";
import { parseJson, parseJsonRecord } from "@otk/json";
import { outcomeTime } from "./native-outcome-time.ts";
import type { NativeSessionView } from "./session-view.ts";
import type { NativeSourceViewFact, SessionFailureFact } from "@otk/contract";
import type { RequestOrigin } from "./native-operation.ts";
import type { AppliedSelection } from "./selection-plan.ts";
import { sessionErrorMessage } from "./session-errors.ts";
import {
  nativeSource,
  parseSourceRef,
  referenced,
  sourceAt,
  sourceFailure,
} from "./native-source.ts";
import { QuestionTurnWatch } from "./question-turns.ts";
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import type {
  MessagesListResult,
  MessagesSnapshotResult,
  ReplyRangeFact,
} from "@otk/contract";
import {
  compareMessages,
  MAX_MESSAGE_CURSOR_LENGTH,
  MESSAGE_PAGE_SIZE,
} from "./native-page-order.ts";
import type {
  LatestPrompt,
  Message,
  NativePart,
  TextIdentity,
} from "./native-transcript-content.ts";
import type {
  ClockedObservation as ClockedContent,
  FixtureClock as ContentClock,
  FixtureInvalidation as TranscriptInvalidation,
  FixtureObservation,
  FixturePage as MessagePage,
  FixtureVersion as TranscriptVersion,
  ReplayObservation as ContentOp,
  RevertCommit,
} from "./transcript-observations.ts";
import type { MessagePolicy } from "./native-policies.ts";
import {
  type Derived,
  type HelperSummary,
  knownDerived,
} from "./native-derived.ts";
import type { UsageSummary } from "./native-usage.ts";
import type { CatalogAgent } from "./catalog-facts.ts";
import { errorTag, type V2Client, V2MissingSession } from "./client.ts";
import {
  eventMessage,
  knownSessionEvent,
  Messages,
  nativeCursor,
  nativeForwardCursor,
  type NativeMessage,
  type NativeSession,
  SCAN_ROWS,
} from "./messages.ts";
import {
  applyInboxDeliveryChange,
  assistantSettled,
  completeTokens,
  deriveInboxMessage,
  inboxMessage,
  interruptionRecord,
  lifecycleRecord,
  mapMessage,
  mapSession,
  type MessageContext,
  millis,
  partID,
  record,
  requestOutcome,
  text,
} from "./map.ts";
import { mapTool } from "./tool-interpretation.ts";
import { HelperEdges } from "./helper-edges.ts";
import { requestFailureRecord } from "./request-failure.ts";
import {
  positionOrder,
  requestKey,
  type RequestPosition,
  type RequestRetention,
  retainedRequestMessage,
  V2RequestRetention,
} from "./request-retention.ts";
import {
  liveTurnSelection,
  MAX_NEWEST_TURN_ROWS,
  newestTurnRawLimit,
  type PrefetchInput,
  type PrefetchPage,
  shouldExpandNewestTurnPage,
  type TranscriptFacts,
  type TranscriptInput,
  TranscriptReads,
} from "./transcript-reads.ts";
import {
  isTurnAnchorMessage,
  syntheticSourceFromMetadata,
} from "./turn-anchor.ts";
import type {
  NativeHead,
  NativeHeadInput,
} from "./native-transcript-position.ts";
import { MessagePrefetchCache } from "./prefetch.ts";
import type { MessageRecovery } from "./recovery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { sessionEventSequence, type V2Event } from "./stream.ts";
import { revertSession } from "./session-actions.ts";
import { AgentColors } from "./agent-colors.ts";
import {
  alignedPageTurns,
  nativeMessageFact,
  nativePageResult,
  nativePageSession,
  nativePartFact,
  type TranscriptReportTarget,
  type V2PageFacts,
  V2TranscriptReports,
} from "./transcript-reports.ts";
interface Baseline {
  raw: NativeSession;
  /** Native acquisition boundary, independent of the host's replay clock. */
  cursorKey: string;
  controller: AbortController;
  prompt?: LatestPrompt;
  /** Latest causal turn anchor (real user prompt or turn-triggering synthetic),
   * separate from `prompt` (real user prompt for Timeline/composer/Undo). */
  turnAnchor?: string;
  /** Currently open turn ID for live mid-turn system/permission attachment. */
  openTurn?: string;
  /** Incremented whenever a live event mutates `openTurn`, fencing async
   * snapshot/facts reads so stale pre-await `metadata.openTurn` cannot
   * overwrite a newer live execution-end or turn-opening event. */
  openTurnRevision?: number;
  /** Most recent assistant header for `openTurn` so live superseding turn
   * anchors can settle its `runStatus` to `"done"` without a reload. */
  lastTurnAssistant?: {
    turnID: string;
    message: Extract<Message, { role: "assistant" }>;
  };
  contexts: Map<string, MessageContext>;
  questionWatch?: QuestionTurnWatch;
  /** Monotone API presentation frontier; events never scan acquired history. */
  order?: number;
  source?: string;
  presentation?: NativeSessionView;
  notices?: PublicFailure[];
}

interface CursorPrefetch {
  session: string;
  controller: AbortController;
  promise: Promise<PrefetchPage | undefined>;
}

/** Resolve the native page read size for a transcript page request, preserving
 * an expanded newest-turn window across `reuse` continuations so overflowed
 * native prefixes are never skipped. */
export function resolveNativePageLimit(
  token?: Pick<Cursor, "reuse" | "nativeLimit">,
): number {
  return token?.reuse && token.nativeLimit &&
      token.nativeLimit > MESSAGE_PAGE_SIZE
    ? Math.min(token.nativeLimit, MAX_NEWEST_TURN_ROWS)
    : MESSAGE_PAGE_SIZE;
}

/** Whether `candidate` is at least as recent as `existing` for the same open
 * turn, preventing older-page reads or stale snapshots from regressing
 * `lastTurnAssistant` to an earlier step. */
export function shouldReplaceLastTurnAssistant(
  existing: Extract<Message, { role: "assistant" }> | undefined,
  candidate: Extract<Message, { role: "assistant" }>,
): boolean {
  if (!existing || existing.id === candidate.id) return true;
  return compareMessages(candidate, existing) >= 0;
}

/** Build a header-only settled assistant upsert when a live subsequent turn
 * anchor (`synthetic` `shell`/`subagent` or `user`) supersedes a completed
 * assistant turn without an intervening `idle` record. */
export function buildSettledTurnHeader(
  lastAssistant: Extract<Message, { role: "assistant" }>,
  previousTurnID: string,
  settledAt: number,
): Extract<Message, { role: "assistant" }> | undefined {
  if (
    lastAssistant.runStatus?.state === "done" ||
    lastAssistant.runStatus?.state === "retrying"
  ) return undefined;
  if (
    lastAssistant.time.completed === undefined &&
    lastAssistant.terminal !== true
  ) return undefined;
  const turnID = lastAssistant.replyTo ?? previousTurnID;
  return {
    ...lastAssistant,
    parts: [],
    runStatus: {
      turnID,
      at: lastAssistant.time.completed ?? settledAt,
      state: "done",
    },
  };
}

/** Whether an async facts/page snapshot's `metadata.openTurn` may still be
 * applied to the baseline (true only when no live event mutated `openTurn`
 * since the snapshot read began). */
export function shouldApplyOpenTurnSnapshot(
  beforeRevision: number,
  currentRevision: number,
): boolean {
  return beforeRevision === currentRevision;
}

/** Resolve the open turn ID for a live mid-turn observation (permission
 * settlement, retry schedule, or instructions update); returns undefined when
 * no turn is active so pre-prompt / post-idle records stay unattached. */
export function resolveActiveTurnReplyTo(input: {
  existingReplyTo?: string;
  liveReplyTo?: string;
  assistantReplyTo?: string;
  eventParentID?: string;
  openTurn?: string;
}): string | undefined {
  return input.existingReplyTo ?? input.liveReplyTo ??
    input.assistantReplyTo ?? input.eventParentID ?? input.openTurn;
}

/** Compute monotonic live sourceOrder when a native event lacks a durable
 * sequence so live messages never sort before an acquired SQL baseline and get
 * dropped by the client's acquired-range fence. */
export function nextLiveSourceOrder(
  baseline: Pick<Baseline, "source" | "order"> | undefined,
  sequence: number | undefined,
  nextRevision: () => number,
): number {
  if (baseline?.source?.startsWith("api")) return (baseline.order ?? 0) + 1;
  if (sequence !== undefined) return sequence;
  const revision = nextRevision();
  return baseline?.order !== undefined
    ? Math.max(Math.floor(baseline.order) + 1, revision)
    : revision;
}

/** Reuse a scalar history witness only when it proves the point unchanged.
 * Forced repairs, explicit targets and deferred points never reuse scan heads. */
export function shouldSkipUnchangedHistoryPoint(input: {
  point: string;
  witness: NativeHead | undefined;
  current: NativeHead | undefined;
  explicitTarget: boolean;
  deferred: boolean;
  forced: boolean;
  fromCheckpoint: boolean;
}): boolean {
  const { witness, current } = input;
  if (!witness || !current) return false;
  if (witness.id !== input.point || current.id !== input.point) return false;
  if (
    !input.fromCheckpoint &&
    (input.forced || input.explicitTarget || input.deferred)
  ) return false;
  if (
    witness.seq === undefined || witness.updated === undefined ||
    current.seq === undefined || current.updated === undefined
  ) return false;
  return current.seq === witness.seq && current.updated === witness.updated;
}

function replaceBaselineSession(baseline: Baseline, raw: NativeSession): void {
  baseline.raw = raw;
  baseline.presentation = undefined;
}

/** A model selection replaces its variant, including the default (absent) one. */
function mergePromptSelection(
  current: LatestPrompt,
  patch: Pick<LatestPrompt, "agent" | "model" | "variant">,
): LatestPrompt {
  return {
    ...current,
    ...patch,
    ...(patch.model ? { variant: patch.variant } : {}),
  };
}

/** A current composer sends against the actual native session, not a historical
 * switch row. A staged rewind instead keeps the selection at its cutoff. */
function currentPrompt(
  raw: NativeSession,
  prompt?: LatestPrompt,
): LatestPrompt | undefined {
  if (!prompt || raw.revert?.messageID || !raw.model) return prompt;
  return {
    ...prompt,
    model: { provider: raw.model.providerID, model: raw.model.id },
    variant: raw.model.variant,
  };
}
interface Cursor {
  v: 3;
  session: string;
  epoch: string;
  cutoff: string | null;
  native: string;
  source: string;
  retained?: { created: number; id: string; order?: number };
  revision: number;
  unanchored?: {
    before?: { created: number; id: string };
    pending: string[];
    exhausted: boolean;
  };
  reuse?: boolean;
  /** Preserved expanded newest-turn native window size across `reuse` pages. */
  nativeLimit?: number;
  snapshot?: true;
}
type ShellMessage = Extract<NativeMessage, { type: "shell" }>;
interface LiveShell {
  session: string;
  raw: ShellMessage;
  context: MessageContext;
  location: { directory: string };
  controller: AbortController;
  task: Promise<void>;
}
interface HistoryCheck {
  pending?: boolean;
  anchor?: string;
  /** Scan progress; only coveredSeq can suppress delayed body events. */
  head?: NativeHead;
  coveredSeq?: number;
  checkpoint?: NativeHead;
  controller: AbortController;
  task?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  dirty: boolean;
  targets: Set<string>;
  deferred: Set<string>;
}
/** API snapshots and staged events describe the same boundary, including file mode. */
function boundaryKey(revert: unknown): string {
  const value = record(revert);
  return JSON.stringify([
    text(value.messageID) ?? null,
    text(value.partID) ?? null,
    text(value.snapshot) ?? null,
    Array.isArray(value.files)
      ? value.files.map((raw) => {
        const file = record(raw);
        return [
          file.file,
          file.patch,
          file.additions,
          file.deletions,
          file.status,
          file.more,
        ];
      })
      : null,
  ]);
}
const encode = (value: Cursor) =>
  btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(
    /=+$/,
    "",
  );
function cursorEdge(value: unknown, sequence: boolean): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edge = value as Record<string, unknown>;
  return Object.keys(edge).every((key) =>
    ["created", "id", ...(sequence ? ["order"] : [])].includes(key)
  ) &&
    Number.isFinite(edge.created) && typeof edge.id === "string" &&
    (edge.order === undefined || Number.isFinite(edge.order));
}
function decode(token: string): Cursor {
  try {
    if (
      !token || token.length > MAX_MESSAGE_CURSOR_LENGTH ||
      !/^[\w-]+$/.test(token)
    ) throw new Error();
    const v = parseJson<Cursor>(
      atob(token.replaceAll("-", "+").replaceAll("_", "/")),
    );
    if (
      Object.keys(v).some((key) =>
        ![
          "v",
          "session",
          "epoch",
          "cutoff",
          "native",
          "source",
          "retained",
          "revision",
          "unanchored",
          "reuse",
          "nativeLimit",
          "snapshot",
        ].includes(key)
      ) ||
      v.v !== 3 || typeof v.session !== "string" ||
      typeof v.epoch !== "string" || typeof v.native !== "string" ||
      (!v.native && !v.retained && !v.unanchored) ||
      typeof v.source !== "string" || !v.source ||
      !Number.isSafeInteger(v.revision) || v.revision < 0 ||
      (v.reuse !== undefined && typeof v.reuse !== "boolean") ||
      (v.nativeLimit !== undefined &&
        (v.reuse !== true || !Number.isSafeInteger(v.nativeLimit) ||
          v.nativeLimit <= MESSAGE_PAGE_SIZE ||
          v.nativeLimit > MAX_NEWEST_TURN_ROWS)) ||
      (v.snapshot !== undefined && v.snapshot !== true) ||
      (v.retained !== undefined &&
        !cursorEdge(v.retained, true)) ||
      (v.unanchored !== undefined && (
        !v.unanchored || typeof v.unanchored !== "object" ||
        Array.isArray(v.unanchored) ||
        Object.keys(v.unanchored).some((key) =>
          !["before", "pending", "exhausted"].includes(key)
        ) ||
        typeof v.unanchored.exhausted !== "boolean" ||
        !Array.isArray(v.unanchored.pending) ||
        v.unanchored.pending.length > MAX_NEWEST_TURN_ROWS ||
        v.unanchored.pending.some((id: unknown) =>
          typeof id !== "string" || !id
        ) ||
        new Set(v.unanchored.pending).size !== v.unanchored.pending.length ||
        (v.unanchored.before !== undefined &&
          !cursorEdge(v.unanchored.before, false))
      )) ||
      (v.source.startsWith("sql") !== (v.unanchored !== undefined)) ||
      v.source.length > 512 ||
      (v.cutoff !== null && typeof v.cutoff !== "string")
    ) throw new Error();
    return v;
  } catch {
    throw new HarnessError(
      "params",
      "This message continuation is not valid.",
    );
  }
}
type FixtureTextPart = Extract<NativePart, { kind: "text" | "reasoning" }>;
type FixtureTextIdentity = TextIdentity;

/** Direct fixtures borrow the host's real publication and replay owner. */
interface FixturePublication {
  readonly replay: {
    clock(id: string): ContentClock;
    version(id: string): TranscriptVersion;
    revisions(
      id: string,
      messageIDs: readonly string[],
    ): Record<string, number>;
    observeWitness(id: string, messageID: string): void;
    retireView(id: string): boolean;
    capture(id: string): {
      readonly from: ContentClock;
      seal(): { clock: ContentClock; events: ClockedContent[] };
      release(): void;
    };
    delivery: {
      record(input: {
        sessionID: string;
        operation: ContentOp["op"];
        state: "unsubscribed";
        messageID?: string;
      }): void;
    };
  };
  bind(
    emit: (id: string, op: ContentOp, clock?: ContentClock) => void,
    decoratePart: (part: NativePart, messageID: string) => NativePart,
  ): void;
  publish(id: string, event: FixtureObservation, durable?: boolean): void;
  retain(id: string, event: FixtureObservation): void;
  source(
    partID: string,
    id: string,
    messageID: string,
    checkpoint?: string,
  ): string | undefined;
  subscriptions(id: string, count: number): void;
  sessionEnded(
    id: string,
    state: "idle" | "error" | "aborted" | "deleted",
  ): void;
  resetClock(id?: string): void;
  release(id?: string): void;
  invalidate(id?: string): TranscriptInvalidation;
  rebind(retained: (id: string, message: string, part: string) => void): void;
  disconnect(): void;
  replyRemoved(id: string, messageID: string): void;
  replyEnded(id: string, messageID: string): void;
  replyOpened(id: string, messageID: string): void;
  observePart(
    id: string,
    messageID: string,
    part: FixtureTextIdentity,
    checkpoint: () => { text: string },
    ended?: boolean,
  ): FixtureTextPart;
  overlay(message: Message): Message;
  checkpoint(id: string): void;
  pageCatchup(
    events: readonly ClockedContent[],
    recovering: MessagePage["recovering"],
  ): ClockedContent[];
  part(
    id: string,
    messageID: string,
    partID: string,
  ): FixtureTextPart | undefined;
  append(id: string, messageID: string, partID: string, delta: string): boolean;
  open(
    id: string,
    messageID: string,
    part: FixtureTextIdentity,
    text: string,
  ): FixtureTextPart;
  partEnded(
    id: string,
    messageID: string,
    part: FixtureTextIdentity,
    text: string,
  ): FixtureTextPart;
  ownerLost(): void;
  stop(): void;
}

/** Direct legacy fixtures still exercise the pre-host wire projection. */
interface LegacyTranscriptFixtureOptions {
  publication: FixturePublication;
  projectPart(part: NativePart, role?: Message["role"]): NativePart;
  readPage(
    id: string,
    signal: AbortSignal | undefined,
    read: () => Promise<MessagePage>,
  ): Promise<MessagePage>;
  coverage?(
    sessionID: string,
    turns: readonly string[],
    signal: AbortSignal,
    cutoff: string | undefined,
    boundary: { messageID: string; created: number },
  ): Promise<TranscriptFacts["metadata"]>;
  requestTranscriptCoverage?(
    sessionID: string,
    priority: "attention" | "background",
  ): void;
  createRecovery(
    options: ConstructorParameters<typeof MessageRecovery>[0],
  ): MessageRecovery;
  reports?: TranscriptReportTarget;
  content(
    session: string,
    event: ContentOp,
    clock?: ContentClock,
  ): void;
  invalidated(value: TranscriptInvalidation): void;
  heldRepair?(
    id: string,
    target:
      | { kind: "message"; messageID: string }
      | { kind: "revert"; boundaryID?: string }
      | { kind: "compaction" },
  ): void;
  summaries?(
    id: string,
    turns: readonly string[],
  ): Record<string, Derived<UsageSummary>>;
  helper?(id: string): HelperSummary | undefined;
  requestHelper?(id: string): void;
  agents?(
    directory: string,
    signal: AbortSignal,
  ): Promise<readonly CatalogAgent[]>;
}

type NativeSnapshotScope = NonNullable<
  import("@otk/contract").MessagesSnapshotInput["scope"]
>;
type FixtureSnapshotScope = NativeSnapshotScope & { validate?: boolean };

export type MissingLiveAction = "none" | "request-message" | "terminal-message";

export function classifyMissingLiveEvent(input: {
  subscribed: boolean;
  hasLive: boolean;
  eventType: string;
}): MissingLiveAction {
  if (!input.subscribed || input.hasLive) return "none";
  if (
    input.eventType === "session.step.ended" ||
    input.eventType === "session.step.failed"
  ) return "terminal-message";
  if (
    input.eventType === "session.step.streamed" ||
    input.eventType === "session.text.started" ||
    input.eventType === "session.text.delta" ||
    input.eventType === "session.text.ended" ||
    input.eventType === "session.reasoning.started" ||
    input.eventType === "session.reasoning.delta" ||
    input.eventType === "session.reasoning.ended"
  ) return "request-message";
  return "none";
}

export type ReconnectBackfillPlan =
  | { id: string; mode: "from"; start: string }
  | { id: string; mode: "tail" };

export const RECONNECT_TAIL_BACKFILL_LIMIT = 4;

export function planReconnectBackfills(input: {
  subscriptions: Iterable<string>;
  live: Iterable<{
    session: string;
    raw: { id: string };
    context: { order: number };
  }>;
  anchors: ReadonlyMap<string, string>;
  activeSessionIDs?: ReadonlySet<string>;
}): ReconnectBackfillPlan[] {
  const liveBySession = new Map<string, { id: string; order: number }>();
  for (const entry of input.live) {
    const existing = liveBySession.get(entry.session);
    if (!existing || entry.context.order < existing.order) {
      liveBySession.set(entry.session, {
        id: entry.raw.id,
        order: entry.context.order,
      });
    }
  }
  const plans: ReconnectBackfillPlan[] = [];
  for (const id of input.subscriptions) {
    const earliest = liveBySession.get(id);
    if (earliest) {
      plans.push({ id, mode: "from", start: earliest.id });
      continue;
    }
    const anchor = input.anchors.get(id);
    if (anchor) {
      plans.push({ id, mode: "from", start: anchor });
      continue;
    }
    if (input.activeSessionIDs?.has(id)) {
      plans.push({ id, mode: "tail" });
    }
  }
  return plans;
}

export function isRecoverableBackfillError(error: unknown): boolean {
  if (error instanceof V2MissingSession) return true;
  if (errorTag(error) === "InvalidCursorError") return true;
  if (
    error instanceof HarnessError &&
    (error.code === "message" || error.code === "session" ||
      error.code === "unavailable" || error.code === "cursor-stale")
  ) return true;
  if (
    error instanceof OperationFailure &&
    (error.outcome === "unavailable" || error.code === "session" ||
      error.code === "message" ||
      errorTag(error.cause) === "InvalidCursorError" ||
      (error.cause as { detail?: { kind?: string } } | undefined)?.detail
          ?.kind === "InvalidCursorError")
  ) return true;
  return false;
}

export function shouldReconcileRootHold(input: {
  isHelperChild: boolean;
  active: boolean;
  missedEvents: boolean;
  hasLive: boolean;
  snapshotted: boolean;
}): boolean {
  return !input.isHelperChild && !input.hasLive && !input.snapshotted &&
    (input.active || input.missedEvents);
}

/** One demand-owned native transcript lifetime for pages, source and prefetch. */
export class Transcript {
  readonly #reports?: V2TranscriptReports;
  readonly #legacy?: LegacyTranscriptFixtureOptions;
  readonly colors?: AgentColors;
  get replay(): FixturePublication["replay"] {
    return this.publication.replay;
  }
  /** Only direct legacy fixtures have a publication owner. */
  get publication(): FixturePublication {
    const value = this.#legacy?.publication;
    if (!value) throw new Error("No legacy transcript fixture");
    return value;
  }
  readonly reader: Messages;
  readonly #legacyRecovery?: MessageRecovery;
  get recovery(): MessageRecovery {
    const value = this.#legacyRecovery;
    if (!value) throw new Error("No legacy transcript recovery fixture");
    return value;
  }
  #baselines = new Map<string, Baseline>();
  #boundaryUses = new Map<string, {
    count: number;
    retire: boolean;
    controller: AbortController;
  }>();
  #opening = new Map<
    string,
    {
      controller: AbortController;
      promise: Promise<Baseline>;
      users: number;
      settled: boolean;
    }
  >();
  #subscriptions = new Set<string>();
  #missingLiveNotified = new Set<string>();
  #missedWhileUnsubscribed = new Set<string>();
  #liveEventEpoch = new Map<string, number>();
  #lastAnchor = new Map<string, string>();
  #activeTailReads = new Map<string, AbortController>();
  #live = new Map<
    string,
    {
      session: string;
      raw: Extract<NativeMessage, { type: "assistant" }>;
      context: MessageContext;
      endedParts: Set<string>;
    }
  >();
  #cache?: MessagePrefetchCache;
  #prefetch = new Map<string, CursorPrefetch>();
  #lifetime = new AbortController();
  #archiveGeneration = crypto.randomUUID();
  #archiveBoundaries = new Map<string, string>();
  #archiveEpoch(id: string): string {
    const { generation, revision } = this.replay.version(id);
    return `${this.#archiveGeneration}:${generation}:${revision}`;
  }
  #nativeArchiveKey(id: string): string {
    let key = this.#archiveBoundaries.get(id);
    if (!key) {
      key = `${this.#archiveGeneration}:${crypto.randomUUID()}`;
      this.#archiveBoundaries.set(id, key);
    }
    return key;
  }
  #revisions = 0;
  /** Last durable sequence per session aggregate delivered on this connection. */
  #watermarks = new Map<string, number>();
  /** Observations awaiting the next durable event of their session, in order. */
  #anchors = new Map<string, string[]>();
  #client?: V2Client;
  #shells = new Map<string, LiveShell>();
  #shellLookups = new Map<
    string,
    { session: string; event: V2Event; controller: AbortController }
  >();
  #retireShellLookup(key: string): void {
    const work = this.#shellLookups.get(key);
    this.#shellLookups.delete(key);
    work?.controller.abort();
  }
  #releaseShellLookups(id?: string): void {
    for (const [key, work] of this.#shellLookups) {
      if (id !== undefined && work.session !== id) continue;
      this.#retireShellLookup(key);
    }
  }
  #shellRecords = new Map<
    string,
    Map<string, { messageID: string; settled?: ShellMessage }>
  >();
  /** Sessions whose held running compaction preview is already invalidated. */
  #staleCompactions = new Set<string>();
  #holds = new Map<string, AbortController>();
  #helperChildren = new Set<string>();
  /** Live lifecycle authority, never replaced by historical mapping. */
  #compactions = new Map<
    string,
    Extract<NativeMessage, { type: "compaction" }>
  >();
  #finished = new Map<string, Map<string, { start?: number; at?: number }>>();
  #boundaries = new Map<string, string>();
  #revertCommits = new Map<string, RevertCommit>();
  readonly revertCommit = {
    latest: (id: string): RevertCommit | undefined =>
      this.#revertCommits.get(id),
  };
  /** Observed queued inbox items (kind + cached payload/created), by session and inbox ID. */
  #queued = new Map<
    string,
    Map<
      string,
      { kind: string; item?: Record<string, unknown>; created?: number }
    >
  >();
  #tasks = new Set<Promise<unknown>>();
  #checking = false;
  /** Scalar coverage only. Canonical bodies remain in native history. */
  #history = new Map<string, HistoryCheck>();
  #backfills = new Map<string, AbortController>();
  #cancelBackfills(id?: string): void {
    for (const [session, controller] of this.#backfills) {
      if (id !== undefined && session !== id) continue;
      this.#backfills.delete(session);
      controller.abort();
    }
  }
  #helperLinks = new Map<
    string,
    {
      parent: string;
      message: string;
      part: string;
      child: string;
      revision: number;
    }
  >();
  #helperHints = new Set<string>();
  #helperReads = new Map<
    string,
    { controller: AbortController; dirty: boolean }
  >();
  #helperProgress = new Map<string, HelperSummary>();
  #own<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    void task.then(
      () => this.#tasks.delete(task),
      () => this.#tasks.delete(task),
    );
    return task;
  }
  start(): void {
    if (this.#lifetime.signal.aborted) {
      this.#lifetime = new AbortController();
      this.#archiveGeneration = crypto.randomUUID();
    }
    this.#checking = true;
    for (const [id, work] of this.#history) this.#armHistory(id, work);
  }
  #releaseHistory(id?: string): void {
    for (const [key, work] of this.#history) {
      if (id !== undefined && key !== id) continue;
      this.#history.delete(key);
      clearTimeout(work.timer);
      work.controller.abort();
    }
  }
  #armHistory(id: string, work: HistoryCheck): void {
    if (
      !this.#checking || work.timer !== undefined || work.task ||
      work.pending ||
      this.#history.get(id) !== work || !this.#subscriptions.has(id)
    ) return;
    work.timer = setTimeout(() => {
      work.timer = undefined;
      void this.check(id).catch(this.options.diagnostic);
    }, this.options.policy.retryms);
  }
  #seedHistory(id: string, anchor?: string): void {
    this.#rememberAnchor(id, anchor);
    if (!this.#subscriptions.has(id)) return;
    // Only a new native tail page moves the acquisition frontier. Live upserts
    // cannot certify the missing interval before them.
    let work = this.#history.get(id);
    if (!work) {
      work = {
        anchor,
        controller: new AbortController(),
        dirty: false,
        targets: new Set(),
        deferred: new Set(),
      };
      this.#history.set(id, work);
    }
    if (work.pending) {
      work.pending = false;
      work.anchor = anchor;
    }
    this.#armHistory(id, work);
  }
  #repairHistory(id: string, target?: string): void {
    const work = this.#history.get(id);
    if (!work) {
      this.#publish(id, { op: "stream.reconcile" });
      return;
    }
    work.dirty = true;
    if (target) work.targets.add(target);
    if (work.pending) return;
    else this.#publish(id, { op: "stream.reconcile" });
    // Repairs are owned and joined, but never wait in the serial SSE handler.
    queueMicrotask(() => {
      void this.check(id).catch(this.options.diagnostic);
    });
  }
  #questionEdge(
    id: string,
    parent: string | undefined,
    question = false,
  ): void {
    const baseline = this.#baselines.get(id);
    if (!baseline || !this.#subscriptions.has(id)) return;
    if (
      (baseline.questionWatch ??= new QuestionTurnWatch()).edge(
        parent,
        question,
      )
    ) {
      this.#publish(id, { op: "stream.reconcile" });
    }
  }
  /** Compare native history, independently of native-event dispatch progress. */
  check(id: string): Promise<void> {
    const work = this.#history.get(id), baseline = this.#baselines.get(id);
    if (!work || work.pending || !baseline || !this.#subscriptions.has(id)) {
      return Promise.resolve();
    }
    if (work.task) return work.task;
    clearTimeout(work.timer);
    work.timer = undefined;
    const signal = AbortSignal.any([
      work.controller.signal,
      baseline.controller.signal,
      this.#lifetime.signal,
    ]);
    let retryTargets: string[] = [];
    const task = this.#own(
      (async () => {
        do {
          const forced = work.dirty, targets = [...work.targets];
          retryTargets = targets;
          work.dirty = false;
          work.targets.clear();
          const cutoff = baseline.raw.revert?.messageID;
          const nativeHead = await this.options.head?.(
            { sessionID: id, cutoff },
            signal,
          );
          signal.throwIfAborted();
          let head = nativeHead ?? null;
          let last: NativeMessage | undefined;
          if (!head) {
            last = (await this.reader.page(
              id,
              1,
              cutoff !== undefined ? nativeCursor(cutoff) : undefined,
              signal,
              undefined,
              "history",
            )).items.at(-1);
            head = last ? { id: last.id } : null;
          }
          signal.throwIfAborted();
          if (!head) {
            if (work.anchor) this.invalidate(id);
            return;
          }
          const unchanged = JSON.stringify(work.head) === JSON.stringify(head);
          const deferred = [...work.deferred].filter((message) =>
            !this.#legacyRecovery?.owns(id, message)
          );
          if (!forced && unchanged && !deferred.length) continue;
          // The scan can advance past a point owned by fine recovery, but its
          // identity must survive until a canonical body covers it.
          const defer = (message: string) => {
            if (!this.#legacyRecovery?.owns(id, message)) return false;
            work.deferred.add(message);
            return true;
          };
          const publish = async (rows: NativeMessage[]) => {
            const openTurnRevision = baseline.openTurnRevision ?? 0;
            const facts = await this.#facts({
              sessionID: id,
              messages: rows.map((r) => r.id),
              cutoff,
              purpose: "history",
            }, signal);
            signal.throwIfAborted();
            this.#acceptFacts(baseline, facts, openTurnRevision);
            for (const raw of rows) {
              // Fine replacement owns its missing source, including failed
              // checkpoints. History discovery cannot become an implicit Retry.
              if (defer(raw.id)) continue;
              const context = facts.contexts[raw.id];
              if (!context) {
                throw new HarnessError(
                  "capture-stale",
                  "Native history changed during repair",
                );
              }
              if (raw.type === "idle" && raw.outcome === "failed") {
                await this.#executionFailure(
                  id,
                  raw.id,
                  raw.error,
                  millis(raw.time.created),
                  context,
                  baseline.raw.title,
                  facts.source.startsWith("sql") ? context.order : undefined,
                  signal,
                );
              } else {
                const message = await this.#mapWithHelperEdges(
                  raw,
                  id,
                  context,
                  signal,
                );
                if (message) {
                  this.#publish(id, { op: "message.upsert", message });
                }
              }
              work.deferred.delete(raw.id);
            }
          };
          const explicitTargets = new Set(
            targets.filter((target) => baseline.contexts.has(target)),
          );
          const deferredPoints = new Set(deferred);
          const points = new Set([...explicitTargets, ...deferredPoints]);
          const anchor = work.anchor;
          const scan = forced || !unchanged;
          if (scan && anchor) points.add(anchor);
          try {
            // In-place changes may target an older, acquired native identity.
            for (const point of points) {
              if (defer(point)) continue;
              const fromCheckpoint = work.checkpoint?.id === point;
              const witness = fromCheckpoint
                ? work.checkpoint
                : !forced && point === anchor &&
                    !explicitTargets.has(point) && !deferredPoints.has(point) &&
                    work.head?.id === point && work.head.seq !== undefined &&
                    work.head.updated !== undefined
                ? work.head
                : undefined;
              if (witness) {
                const current = nativeHead?.id === point
                  ? nativeHead
                  : await this.options.head?.({
                    sessionID: id,
                    cutoff,
                    messageID: point,
                  }, signal);
                signal.throwIfAborted();
                if (defer(point)) continue;
                if (
                  shouldSkipUnchangedHistoryPoint({
                    point,
                    witness,
                    current: current ?? undefined,
                    explicitTarget: explicitTargets.has(point),
                    deferred: deferredPoints.has(point),
                    forced,
                    fromCheckpoint,
                  })
                ) {
                  if (fromCheckpoint) {
                    work.deferred.delete(point);
                    work.checkpoint = undefined;
                  }
                  continue;
                }
              }
              await publish([
                last?.id === point
                  ? last
                  : await this.reader.get(id, point, signal, "history"),
              ]);
            }
          } catch (error) {
            if (errorTag(error) !== "MessageNotFoundError") throw error;
            // Removal/revert changes the acquisition boundary too. Its canonical
            // page must reacquire the session header, not reuse this old cutoff.
            this.invalidate(id);
            return;
          }
          if (
            scan && (!anchor ||
              !await this.reader.supportsAnchoredPaging(id, signal))
          ) {
            let cursor: string | undefined = cutoff !== undefined
              ? nativeCursor(cutoff)
              : undefined;
            do {
              const page = await this.reader.page(
                id,
                SCAN_ROWS,
                cursor,
                signal,
                undefined,
                "history",
              );
              const at = page.items.findIndex((r) => r.id === anchor);
              await publish(at < 0 ? page.items : page.items.slice(at + 1));
              if (at >= 0 || !page.next) break;
              if (page.next === cursor) {
                throw new HarnessError(
                  "capture-stale",
                  "Native history cursor did not advance",
                );
              }
              cursor = page.next;
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
            } while (true);
          } else if (scan && anchor && anchor !== head.id) {
            let cursor: string | undefined = nativeForwardCursor(anchor);
            do {
              const page = await this.reader.forward(
                id,
                cursor,
                signal,
                "history",
              );
              const end = page.items.findIndex((r) => r.id === head.id);
              // Seal only the head observed above. Later native appends belong to
              // the next check; staged reverts never acquire their hidden suffix.
              await publish(
                end < 0 ? page.items : page.items.slice(0, end + 1),
              );
              if (end >= 0) break;
              if (!page.next || page.next === cursor) {
                throw new HarnessError(
                  "capture-stale",
                  "Native history head changed during repair",
                );
              }
              cursor = page.next;
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
            } while (true);
          }
          signal.throwIfAborted();
          work.anchor = head.id;
          work.head = head;
          if (!work.deferred.size) work.coveredSeq = head.seq;
          retryTargets = [];
        } while (work.dirty);
      })().catch((error) => {
        if (signal.aborted) return;
        work.dirty = true;
        for (const target of retryTargets) work.targets.add(target);
        // A failed observation is not a complete empty transcript. The canonical
        // read owner surfaces failure and retries; preserve existing content.
        this.#publish(id, { op: "stream.reconcile" });
        throw error;
      }).finally(() => {
        work.task = undefined;
        this.#armHistory(id, work);
      }),
    );
    work.task = task;
    return task;
  }
  readonly requests: RequestRetention;
  readonly helperEdges: HelperEdges;
  #executionFailures = new Map<string, Promise<Message>>();
  constructor(
    readonly options:
      & {
        client(): V2Client;
        policy: MessagePolicy;
        requests?: RequestRetention;
        storage?: () => import("@otk/contract").Storage | undefined;
        /** Keyed native sequence probe: latest message, or one message's. */
        sequence?(
          input: { sessionID: string; messageID?: string },
          signal: AbortSignal,
        ): Promise<number | undefined>;
        head?(
          input: NativeHeadInput,
          signal: AbortSignal,
        ): Promise<NativeHead | null>;
        facts?(
          input: TranscriptInput,
          signal: AbortSignal,
          messages: Messages,
          observed?: NativeSession,
          lane?: "foreground" | "background",
        ): Promise<TranscriptFacts>;
        prefetch?(
          input: PrefetchInput,
          request: {
            signal: AbortSignal;
            priority: "background";
            optional: true;
          },
        ): Promise<PrefetchPage>;
        diagnostic(error: unknown): void;
        /** Live context recovery enriches an existing observation, never an archive read. */
        recoveredFailure?(
          id: string,
          failure: PublicFailure,
        ): void;
      }
      & ({
        reports: TranscriptReportTarget;
        publication?: never;
      } | LegacyTranscriptFixtureOptions),
  ) {
    this.#reports = options.reports && new V2TranscriptReports(options.reports);
    this.requests = options.requests ??
      new V2RequestRetention(options.storage, undefined, {
        onMigrationError: options.diagnostic,
      });
    this.helperEdges = new HelperEdges(options.diagnostic, options.storage);
    this.reader = new Messages(() => this.#client ?? options.client());
    if (
      options.policy.prefetchms !== undefined &&
      options.policy.prefetchbytes !== undefined
    ) {
      this.#cache = new MessagePrefetchCache({
        prefetchms: options.policy.prefetchms,
        prefetchbytes: options.policy.prefetchbytes,
      });
    }
    if (!options.publication) return;
    this.#legacy = options;
    if (options.agents) {
      this.colors = new AgentColors(
        options.agents,
        (id, colors) => this.#publish(id, { op: "agent.colors", colors }),
        options.diagnostic,
      );
    }
    options.publication.bind(options.content, referenced);
    const witnesses = new WeakMap<
      NativeMessage,
      { work: HistoryCheck; head: NativeHead }
    >();
    this.#legacyRecovery = options.createRecovery({
      concurrency: options.policy.recoveryconcurrency,
      pending: options.policy.recoverypending,
      wanted: (id) => this.#subscriptions.has(id),
      read: async (id, message, signal) => {
        const work = this.#history.get(id);
        let witness: NativeHead | null = null;
        if (work && options.head) {
          try {
            // Witness the actual record, not the head (which can already be
            // an idle boundary). A later edit invalidates this handoff.
            witness = await options.head({
              sessionID: id,
              cutoff: this.#baselines.get(id)?.raw.revert?.messageID,
              messageID: message,
            }, signal);
          } catch (error) {
            signal.throwIfAborted();
            this.options.diagnostic(error);
          }
        }
        const raw = await this.reader.get(id, message, signal);
        signal.throwIfAborted();
        if (work && witness?.id === message) {
          witnesses.set(raw, { work, head: witness });
        }
        return raw;
      },
      emit: async (id, raw, _parts, _generation, terminal, signal) => {
        const baseline = await this.#baseline(id, signal),
          facts = await this.#facts({
            sessionID: id,
            messages: [raw.id],
            cutoff: baseline.raw.revert?.messageID,
          }, signal);
        signal.throwIfAborted();
        const context = facts.contexts[raw.id];
        if (!context) return;
        if (
          terminal && raw.type === "assistant" && !assistantSettled(raw) &&
          !context.terminal && !this.#finished.get(id)?.has(raw.id)
        ) {
          throw new Error("Native response checkpoint is not settled yet");
        }
        const mapped = await this.#mapWithHelperEdges(
          raw,
          id,
          context,
          signal,
          terminal,
          true,
        );
        if (mapped) {
          this.#publish(id, { op: "message.upsert", message: mapped });
          const witness = witnesses.get(raw);
          if (witness && this.#history.get(id) === witness.work) {
            witness.work.checkpoint = witness.head;
          }
        }
      },
      state: (id, messageID, partID, generation, state) =>
        this.#publish(id, {
          op: "stream.recovery",
          messageID,
          partID,
          generation,
          state,
        }),
      reconcile: (id) => this.#publish(id, { op: "stream.reconcile" }),
      failed: options.diagnostic,
    });
  }

  /** The repair owner requests one native point, not a replacement page. */
  async readRepair(
    id: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<import("@otk/contract").MessageFact | undefined> {
    if (messageID.startsWith("request:")) {
      signal.throwIfAborted();
      const message = await retainedRequestMessage(
        this.requests,
        id,
        messageID,
      );
      signal.throwIfAborted();
      return message && nativeMessageFact(message);
    }
    const point = await this.reader.exact(id, messageID, signal);
    signal.throwIfAborted();
    if (point.state === "absent") return;
    const baseline = await this.#baseline(id, signal);
    signal.throwIfAborted();
    const { contexts } = await this.#facts({
      sessionID: id,
      messages: [messageID],
      cutoff: baseline.raw.revert?.messageID,
    }, signal);
    signal.throwIfAborted();
    const context = contexts[messageID];
    if (!context) return;
    const mapped = this.#subscriptions.has(id)
      ? this.#map(point.message, id, context, false, true)
      : mapMessage(point.message, id, context);
    return mapped && nativeMessageFact(mapped);
  }

  #sourcePart<T extends { text: string }>(
    id: string,
    messageID: string,
    partKey: string,
    part: T,
  ): T {
    const reports = this.#reports;
    const acquired = reports
      ? reports.text(id, partKey)
      : this.publication.source(partKey, id, messageID, part.text);
    if (
      acquired === undefined ||
      (reports && part.text.length > acquired.length &&
        part.text.startsWith(acquired))
    ) return part;
    return { ...part, text: acquired };
  }

  /** Derives one referenced source again from the owner that minted it. */
  async source(
    id: string,
    ref: string,
    signal: AbortSignal,
  ): Promise<NativeSourceViewFact> {
    let value: ReturnType<typeof parseSourceRef>;
    try {
      value = parseSourceRef(ref);
    } catch {
      throw sourceFailure("reference");
    }
    let derived: Message | undefined;
    if (value.origin === "request" || value.origin === "record") {
      derived = (await this.requests.get(id, value.id))?.outcome;
      if (!derived) throw sourceFailure(value.origin);
    } else {
      try {
        if (value.origin === "inbox") {
          const inbox = await this.reader.inbox(id, signal);
          if (inbox.state === "unsupported") throw sourceFailure("inbox");
          const row = inbox.items.find((row) => row.id === value.id);
          if (!row) throw sourceFailure("inbox");
          derived = deriveInboxMessage(
            row.id,
            row as unknown as Record<string, unknown>,
            millis(row.time.created),
            id,
            { order: 0 },
          );
        } else {
          const live = this.#live.get(value.id);
          const shell = [...this.#shells.values()].find((owner) =>
            owner.session === id && owner.raw.id === value.id
          );
          const settledShell = this.#shellRecords.get(id)?.values().find(
            (record) => record.messageID === value.id,
          )?.settled;
          let raw = live?.session === id
            ? live.raw
            : settledShell ?? shell?.raw ??
              await this.reader.get(id, value.id, signal);
          if (raw.type === "assistant") {
            const ordinals = { text: 0, reasoning: 0 };
            const terminal = raw.time.completed != null;
            raw = {
              ...raw,
              content: raw.content.map((part) => {
                if (
                  part.type !== "text" && part.type !== "reasoning" || terminal
                ) return part;
                const partKey = partID(
                  raw.id,
                  part.type,
                  ordinals[part.type]++,
                );
                return this.#sourcePart(id, raw.id, partKey, part);
              }),
            };
          }
          derived = mapMessage(
            raw,
            id,
            live?.session === id
              ? live.context
              : shell?.context ?? { order: 0 },
          );
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof HarnessError && error.code.startsWith("source.")) {
          throw error;
        }
        throw sourceFailure(
          error instanceof V2MissingSession ||
            /NotFound/.test(errorTag(error) ?? "")
            ? "message"
            : error instanceof OperationFailure &&
                error.outcome === "unavailable"
            ? "unreachable"
            : "read",
        );
      }
    }
    signal.throwIfAborted();
    const view = sourceAt(derived, value.path);
    if (!view) throw sourceFailure("item");
    return view;
  }
  #activeTurnReplyTo(
    id: string,
    event: V2Event,
    assistant: string | undefined,
    existingReplyTo?: string,
  ): string | undefined {
    const live = assistant
      ? this.#live.get(assistant)
      : [...this.#live.values()].findLast((entry) => entry.session === id);
    const baseline = this.#baselines.get(id);
    return resolveActiveTurnReplyTo({
      existingReplyTo,
      liveReplyTo: live?.context.replyTo ?? live?.raw.id,
      assistantReplyTo: assistant
        ? baseline?.contexts.get(assistant)?.replyTo
        : undefined,
      eventParentID: text(record(event.metadata).parentID),
      openTurn: baseline?.openTurn,
    });
  }
  #assistantContext(
    id: string,
    messageID: string,
    context: MessageContext,
    parentID?: string,
    admitting = false,
  ): MessageContext {
    const baseline = this.#baselines.get(id);
    const accepted = baseline?.contexts.get(messageID);
    const nativeParent = parentID ?? context.nativeParent ??
      this.#live.get(messageID)?.context.nativeParent ?? accepted?.nativeParent;
    const replyTo = nativeParent ?? accepted?.replyTo ??
      context.replyTo ??
      (admitting ? (baseline?.turnAnchor ?? baseline?.prompt?.id) : undefined);
    const result = {
      ...context,
      replyTo,
      ...(nativeParent ? { nativeParent } : {}),
    };
    if (nativeParent) this.#context(baseline, messageID, result);
    return result;
  }
  #causalEvent<T extends ContentOp>(id: string, event: T): T {
    if (event.op !== "message.upsert" || event.message.role !== "assistant") {
      return event;
    }
    const message = event.message;
    const context = this.#assistantContext(id, message.id, {
      order: message.sourceOrder ?? message.time.created,
      replyTo: message.replyTo,
    });
    return context.replyTo === message.replyTo ? event : {
      ...event,
      message: {
        ...message,
        replyTo: context.replyTo,
        ...(context.replyTo && message.runStatus
          ? { runStatus: { ...message.runStatus, turnID: context.replyTo } }
          : {}),
      },
    };
  }
  #publish(id: string, event: FixtureObservation, durable = true): void {
    if (!this.#lifetime.signal.aborted) {
      event = this.#causalEvent(id, event);
      if (this.#reports) {
        switch (event.op) {
          case "message.upsert":
          case "message.remove":
          case "part.upsert":
          case "part.remove":
          case "session.selection":
          case "session.revert.committed":
          case "todo.set":
          case "diff.set":
          case "stream.reconcile":
            this.#reports.publish(id, event);
            return;
        }
      }
      if (!this.#legacy) return;
      if (event.op === "message.upsert") {
        event = {
          ...event,
          message: referenced(
            this.#decorateAgent(event.message, id),
            event.message.id,
          ),
        };
      }
    }
    if (!this.#legacy) return;
    if (event.op === "message.upsert") {
      event = { ...event, message: this.#fixtureResultMessage(event.message) };
    } else if (event.op === "part.upsert") {
      event = { ...event, part: this.#legacy.projectPart(event.part) };
    }
    if (!this.#subscriptions.has(id) || this.#lifetime.signal.aborted) {
      if (!this.#lifetime.signal.aborted) {
        const messageID = event.op === "message.upsert"
          ? event.message.id
          : "messageID" in event
          ? event.messageID
          : undefined;
        if (messageID !== undefined) this.replay.observeWitness(id, messageID);
        if (durable) this.publication.retain(id, event);
      }
      this.replay.delivery.record({
        sessionID: id,
        operation: event.op,
        state: "unsubscribed",
        ...(event.op === "message.upsert"
          ? { messageID: event.message.id }
          : {}),
      });
      return;
    }
    this.publication.publish(id, event, durable);
  }
  /** Diagnostics share the transcript clock and page catchup with body events. */
  error(id: string, state: SessionFailureFact): void {
    if (this.#reports) {
      this.#reports.transcript(id, { state: { failure: state } });
      return;
    }
    if (sessionErrorMessage(state)) {
      this.#legacy?.publication.sessionEnded(id, "error");
    }
    this.#publish(id, {
      op: "session.error",
      errorState: state,
      error: sessionErrorMessage(state),
    });
  }
  #decorateAgent(message: Message, id: string): Message {
    const directory = this.#baselines.get(id)?.raw.location.directory;
    if (!directory || !this.#subscriptions.has(id)) return message;
    const colors = this.colors?.peek(id, directory);
    return message.role !== "context" && message.agent
      ? { ...message, agentColor: colors?.[message.agent] }
      : message;
  }
  async #facts(
    input: TranscriptInput,
    signal: AbortSignal,
    reader = this.reader,
  ): Promise<TranscriptFacts> {
    const raw = this.#baselines.get(input.sessionID)?.raw;
    if (this.options.facts) {
      return await this.options.facts(
        input,
        signal,
        reader,
        raw,
        input.purpose === "history" ? "background" : "foreground",
      );
    }
    return await new TranscriptReads(reader, () => undefined).facts(
      { ...input, live: input.live ?? liveTurnSelection(raw) },
      signal,
    );
  }
  #key(id: string, baseline: Baseline, before: string): string {
    return JSON.stringify([
      id,
      baseline.cursorKey,
      baseline.raw.revert?.messageID ?? null,
      before,
      MESSAGE_PAGE_SIZE,
    ]);
  }
  #context(
    baseline: Baseline | undefined,
    id: string,
    context: MessageContext,
  ): void {
    if (!baseline) return;
    baseline.contexts.set(id, context);
    baseline.order = Math.max(baseline.order ?? 0, context.order);
  }
  #setLiveOpenTurn(
    baseline: Baseline | undefined,
    openTurn: string | undefined,
  ): void {
    if (!baseline) return;
    baseline.openTurn = openTurn;
    baseline.openTurnRevision = (baseline.openTurnRevision ?? 0) + 1;
    if (
      openTurn === undefined ||
      baseline.lastTurnAssistant?.turnID !== openTurn
    ) {
      baseline.lastTurnAssistant = undefined;
    }
  }
  #seedLastTurnAssistant(owner: Baseline, items: readonly Message[]): void {
    const turnID = owner.openTurn;
    if (!turnID) {
      owner.lastTurnAssistant = undefined;
      return;
    }
    const existing = owner.lastTurnAssistant?.turnID === turnID
      ? owner.lastTurnAssistant.message
      : undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      if (m.role !== "assistant") continue;
      if ((m.replyTo ?? m.id) !== turnID) continue;
      if (!shouldReplaceLastTurnAssistant(existing, m)) return;
      owner.lastTurnAssistant = { turnID, message: { ...m, parts: [] } };
      return;
    }
  }
  #settleSupersededOpenTurn(
    id: string,
    baseline: Baseline | undefined,
    nextAnchorID: string,
    settledAt: number,
  ): void {
    if (!baseline) return;
    const previousTurn = baseline.openTurn;
    const last = baseline.lastTurnAssistant;
    baseline.lastTurnAssistant = undefined;
    if (!previousTurn || previousTurn === nextAnchorID) return;
    let deferredLive = false;
    for (const live of this.#live.values()) {
      if (live.session !== id) continue;
      if ((live.context.replyTo ?? live.raw.id) !== previousTurn) continue;
      live.context = { ...live.context, turnSettled: true };
      const liveCtx = baseline.contexts.get(live.raw.id);
      if (liveCtx) {
        baseline.contexts.set(live.raw.id, { ...liveCtx, turnSettled: true });
      }
      if (last && live.raw.id === last.message.id) deferredLive = true;
    }
    if (deferredLive || !last || last.turnID !== previousTurn) return;
    const settled = buildSettledTurnHeader(
      last.message,
      previousTurn,
      settledAt,
    );
    if (!settled) return;
    const ctx = baseline.contexts.get(settled.id);
    if (ctx) baseline.contexts.set(settled.id, { ...ctx, turnSettled: true });
    this.#publish(id, { op: "message.upsert", message: settled });
  }
  #acceptFacts(
    baseline: Baseline,
    facts: TranscriptFacts,
    openTurnRevision?: number,
  ): void {
    if (baseline.source && baseline.source !== facts.source) {
      this.invalidate(ids.encode(baseline.raw.id));
      throw new HarnessError(
        "cursor-stale",
        "Message source changed. Refresh messages.",
      );
    }
    baseline.source = facts.source;
    if (facts.source.startsWith("api")) {
      const anchor = Object.entries(facts.contexts).find(([id]) =>
        baseline.contexts.has(id)
      );
      if (anchor) {
        const shift = baseline.contexts.get(anchor[0])!.order - anchor[1].order;
        for (const ctx of Object.values(facts.contexts)) ctx.order += shift;
        if (facts.cutoffOrder !== undefined) facts.cutoffOrder += shift;
      }
    }
    // Scalar native context is authoritative before the page/replay is sealed.
    // A live step can have arrived while this first capture was still reading.
    baseline.prompt = currentPrompt(baseline.raw, facts.metadata.prompt);
    baseline.turnAnchor = facts.metadata.turnAnchor ?? baseline.prompt?.id;
    if (
      openTurnRevision === undefined ||
      shouldApplyOpenTurnSnapshot(
        openTurnRevision,
        baseline.openTurnRevision ?? 0,
      )
    ) {
      baseline.openTurn = facts.metadata.openTurn;
    }
    for (const [id, context] of Object.entries(facts.contexts)) {
      const live = this.#live.get(id);
      const nativeParent = baseline.contexts.get(id)?.nativeParent ??
        live?.context.nativeParent;
      const accepted = nativeParent
        ? { ...context, replyTo: nativeParent, nativeParent }
        : context;
      this.#context(baseline, id, accepted);
      if (live && accepted.replyTo && (!live.context.replyTo || nativeParent)) {
        live.context = {
          ...live.context,
          replyTo: accepted.replyTo,
          ...(nativeParent ? { nativeParent } : {}),
        };
      }
    }
  }
  changed(id?: string): void {
    this.#cache?.clear(id);
    for (const [key, work] of this.#prefetch) {
      if (id !== undefined && work.session !== id) continue;
      this.#prefetch.delete(key);
      work.controller.abort();
    }
  }
  #next(id: string, baseline: Baseline, before?: string): void {
    if (
      !before || !this.#cache || this.#boundaryUses.get(id)?.retire ||
      (!this.options.prefetch &&
        !(this.#reports && !this.#legacy && this.options.facts))
    ) return;
    const key = this.#key(id, baseline, before);
    if (this.#cache.get(key) || this.#prefetch.has(key)) return;
    const controller = new AbortController(),
      input = {
        sessionID: id,
        messages: [],
        before,
        limit: MESSAGE_PAGE_SIZE,
        cutoff: baseline.raw.revert?.messageID,
      };
    const work: CursorPrefetch = {
      session: id,
      controller,
      promise: Promise.resolve(undefined),
    };
    this.#prefetch.set(key, work);
    const read = this.options.prefetch
      ? this.options.prefetch(input, {
        priority: "background",
        optional: true,
        signal: controller.signal,
      })
      : this.#prefetchNative(input, controller.signal, baseline.raw);
    work.promise = this.#own(
      read.then((value) => {
        if (
          controller.signal.aborted ||
          this.#prefetch.get(key) !== work ||
          this.#baselines.get(id) !== baseline ||
          key !== this.#key(id, baseline, before)
        ) return;
        this.#cache!.put(id, key, value);
        return value;
      }).catch(() => undefined).finally(() => {
        if (this.#prefetch.get(key) === work) this.#prefetch.delete(key);
      }),
    );
  }
  async #joinPrefetch(
    work: CursorPrefetch,
    signal: AbortSignal,
  ): Promise<PrefetchPage | undefined> {
    const cancelled = AbortSignal.any([signal, work.controller.signal]);
    const gate = Promise.withResolvers<PrefetchPage | undefined>();
    const detach = () => gate.resolve(undefined);
    // The caller can leave without cancelling the cursor read for other callers.
    cancelled.addEventListener("abort", detach, { once: true });
    if (cancelled.aborted) detach();
    void work.promise.then(gate.resolve, gate.reject);
    try {
      const value = await gate.promise;
      signal.throwIfAborted();
      return work.controller.signal.aborted ? undefined : value;
    } finally {
      cancelled.removeEventListener("abort", detach);
    }
  }
  async #prefetchNative(
    input: PrefetchInput,
    signal: AbortSignal,
    observed: NativeSession,
  ): Promise<PrefetchPage> {
    const page = await this.reader.page(
      input.sessionID,
      input.limit,
      input.before,
      signal,
      undefined,
      "background",
    );
    const facts = await this.options.facts!(
      { ...input, messages: page.items.map((message) => message.id) },
      signal,
      this.reader,
      observed,
      "background",
    );
    return { page, facts };
  }
  subscriptions(id: string, count: number, project = true): void {
    ids.decode(id);
    if (project) this.#legacy?.publication.subscriptions(id, count);
    // A viewer can retain a new window; parking again makes it stale again.
    this.#staleCompactions.delete(id);
    if (count > 0) {
      this.#subscriptions.add(id);
      const boundary = this.#boundaryUses.get(id);
      if (boundary) boundary.retire = false;
    } else {
      this.#subscriptions.delete(id);
      this.#clearMissingLiveNotified(id);
      this.#missedWhileUnsubscribed.delete(id);
      this.#liveEventEpoch.delete(id);
      this.#lastAnchor.delete(id);
      this.#releaseSubscriberWork(id);
      const boundary = this.#boundaryUses.get(id);
      if (boundary) boundary.retire = true;
      else if (project) this.#releaseViewBoundary(id);
      else this.#releaseBoundary(id);
    }
  }

  #hasLive(id: string): boolean {
    for (const entry of this.#live.values()) {
      if (entry.session === id) return true;
    }
    return false;
  }

  #activeClient(): V2Client | undefined {
    if (this.#client) {
      return this.#client.signal.aborted ? undefined : this.#client;
    }
    try {
      const client = this.options.client();
      return client.signal.aborted ? undefined : client;
    } catch {
      return undefined;
    }
  }

  #requestMissingMessage(id: string, messageID: string): void {
    if (!this.#reports) return;
    const key = `${id}\0${messageID}`;
    if (this.#missingLiveNotified.has(key)) return;
    this.#missingLiveNotified.add(key);
    this.#reports.transcript(id, {
      repair: [{ message: messageID, part: "" }],
    });
  }

  #clearMissingLiveNotified(id?: string): void {
    if (id === undefined) {
      this.#missingLiveNotified.clear();
      return;
    }
    const prefix = `${id}\0`;
    for (const key of this.#missingLiveNotified) {
      if (key.startsWith(prefix)) this.#missingLiveNotified.delete(key);
    }
  }

  #recordMissedUnsubscribed(id: string): void {
    if (this.#missedWhileUnsubscribed.has(id)) return;
    if (this.#missedWhileUnsubscribed.size >= 512) {
      const oldest = this.#missedWhileUnsubscribed.values().next().value;
      if (oldest !== undefined) this.#missedWhileUnsubscribed.delete(oldest);
    }
    this.#missedWhileUnsubscribed.add(id);
  }

  #rememberAnchor(id: string, messageID: string | undefined): void {
    if (!messageID) return;
    this.#lastAnchor.set(id, messageID);
  }

  #bumpLiveEventEpoch(id: string): void {
    this.#liveEventEpoch.set(id, (this.#liveEventEpoch.get(id) ?? 0) + 1);
  }

  #releaseActiveTailReads(id?: string): void {
    for (const [key, controller] of this.#activeTailReads) {
      if (id !== undefined && key !== id) continue;
      this.#activeTailReads.delete(key);
      controller.abort();
    }
  }

  isHelperChild(id: string): boolean {
    return this.#helperChildren.has(id);
  }

  /** A helper hold subscribes without a viewer page read: snapshot the held
   * session's newest facts into the report port once per subscription. */
  hold(id: string, held: boolean): void {
    ids.decode(id);
    if (!held) {
      this.#releaseHold(id);
      return;
    }
    if (
      !this.#reports || !this.#subscriptions.has(id) || this.#holds.has(id) ||
      this.#reports.snapshotted(id)
    ) return;
    const controller = new AbortController();
    this.#holds.set(id, controller);
    this.listFacts(id, undefined, controller.signal).catch((error) => {
      if (!controller.signal.aborted) this.options.diagnostic(error);
    }).finally(() => {
      if (this.#holds.get(id) === controller) this.#holds.delete(id);
    });
  }

  #releaseHold(id?: string): void {
    for (const [key, controller] of this.#holds) {
      if (id !== undefined && key !== id) continue;
      this.#holds.delete(key);
      controller.abort();
    }
  }

  #releaseViewBoundary(id: string): void {
    if (!this.#legacy?.publication.replay.retireView(id)) {
      this.#releaseBoundary(id);
    }
  }

  /** A page or admitted delivery borrows the baseline, not the live subscription. */
  async #withBoundary<T>(
    id: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const lifetime = this.#lifetime.signal;
    lifetime.throwIfAborted();
    signal?.throwIfAborted();
    let use = this.#boundaryUses.get(id);
    if (!use) {
      use = { count: 0, retire: false, controller: new AbortController() };
      this.#boundaryUses.set(id, use);
    }
    use.count++;
    const owned = AbortSignal.any([
      lifetime,
      use.controller.signal,
      ...(signal ? [signal] : []),
    ]);
    try {
      const result = await run(owned);
      owned.throwIfAborted();
      return result;
    } finally {
      if (--use.count === 0 && this.#boundaryUses.get(id) === use) {
        this.#boundaryUses.delete(id);
        if (use.retire) this.#releaseViewBoundary(id);
      }
    }
  }

  #releaseSubscriberWork(id?: string): void {
    this.#releaseHold(id);
    this.#releaseShellLookups(id);
    this.#releaseHistory(id);
    this.colors?.release(id);
    this.#cancelBackfills(id);
    this.#releaseActiveTailReads(id);
    this.changed(id);
    this.#legacyRecovery?.release(id);
    this.#releaseHelpers(id);
    for (const [key, shell] of this.#shells) {
      if (id === undefined || shell.session === id) {
        this.#shells.delete(key);
        shell.controller.abort();
      }
    }
  }

  /**
   * An unviewed session's held running compaction preview goes stale with its
   * first delta: invalidate it once then, not per delta. An end or failure
   * invalidates again; a start begins a new preview.
   */
  #compactionRepair(id: string, type: string): void {
    if (type === "session.compaction.started") {
      this.#staleCompactions.delete(id);
      return;
    }
    if (this.#subscriptions.has(id)) return;
    if (type === "session.compaction.delta") {
      if (this.#staleCompactions.has(id)) return;
      this.#staleCompactions.add(id);
    } else this.#staleCompactions.delete(id);
    if (this.#reports) {
      this.#reports.transcript(id, { invalid: { kind: "compaction" } });
    } else this.#legacy?.heldRepair?.(id, { kind: "compaction" });
  }

  #releaseBoundary(id?: string): void {
    if (id === undefined) this.#finished.clear();
    else this.#finished.delete(id);
    if (id === undefined) this.#boundaries.clear();
    else this.#boundaries.delete(id);
    if (id === undefined) this.#shellRecords.clear();
    else this.#shellRecords.delete(id);
    if (id === undefined) this.#compactions.clear();
    else this.#compactions.delete(id);
    if (id === undefined) this.#queued.clear();
    else this.#queued.delete(id);
    this.#retireBaseline(id);
    this.#legacy?.publication.resetClock(id);
  }

  #retireBaseline(id?: string): void {
    for (const [key, use] of this.#boundaryUses) {
      if (id === undefined || key === id) {
        this.#boundaryUses.delete(key);
        use.controller.abort();
      }
    }
    for (const [key, owner] of this.#opening) {
      if (id === undefined || key === id) {
        this.#opening.delete(key);
        owner.controller.abort();
      }
    }
    for (const [key, baseline] of this.#baselines) {
      if (id === undefined || key === id) {
        this.#baselines.delete(key);
        baseline.controller.abort();
      }
    }
  }

  release(id?: string): void {
    this.#clearMissingLiveNotified(id);
    if (id === undefined) {
      this.#missedWhileUnsubscribed.clear();
      this.#liveEventEpoch.clear();
      this.#lastAnchor.clear();
    } else {
      this.#missedWhileUnsubscribed.delete(id);
      this.#liveEventEpoch.delete(id);
      this.#lastAnchor.delete(id);
    }
    this.#releaseSubscriberWork(id);
    this.#releaseBoundary(id);
    for (const [key, value] of this.#live) {
      if (id === undefined || value.session === id) {
        this.#live.delete(key);
      }
    }
    this.#reports?.releaseText(id);
    this.#legacy?.publication.release(id);
  }
  invalidate(id?: string, retain = false): void {
    if (id === undefined) this.#archiveBoundaries.clear();
    else this.#archiveBoundaries.delete(id);
    this.#releaseShellLookups(id);
    this.#releaseHistory(id);
    this.#cancelBackfills(id);
    this.#releaseActiveTailReads(id);
    this.changed(id);
    this.#legacyRecovery?.release(id);
    this.#releaseHelpers(id);
    for (const [key, shell] of this.#shells) {
      if (id === undefined || shell.session === id) {
        this.#shells.delete(key);
        shell.controller.abort();
      }
    }
    if (id === undefined) this.#shellRecords.clear();
    else this.#shellRecords.delete(id);
    if (id === undefined) this.#compactions.clear();
    else this.#compactions.delete(id);
    if (id === undefined) this.#queued.clear();
    else this.#queued.delete(id);
    this.#retireBaseline(id);
    if (!retain) {
      if (id === undefined) this.#finished.clear();
      else this.#finished.delete(id);
      if (this.#reports) this.#reports.releaseText(id);
      else this.#legacy?.publication.release(id);
      for (const [key, value] of this.#live) {
        if (id === undefined || value.session === id) this.#live.delete(key);
      }
    }
    const legacy = this.#legacy;
    if (legacy && !this.#reports) {
      legacy.invalidated(legacy.publication.invalidate(id));
    }
    if (retain && !this.#reports) {
      legacy?.publication.rebind(
        (session, message, part) => this.recovery.touch(session, message, part),
      );
    }
  }
  disconnect(): void {
    if (this.#reports) {
      this.#reports.suspendText((id) => this.#subscriptions.has(id));
    } else this.#legacy?.publication.disconnect();
    this.#archiveGeneration = crypto.randomUUID();
    this.#archiveBoundaries.clear();
    this.#retireBaseline();
    this.#releaseShellLookups();
    this.#releaseHistory();
    // Undelivered events are missed by contract; watermarks are per connection.
    // Unresolved observations keep their probed (or clock) position.
    this.#watermarks.clear();
    this.#anchors.clear();
    this.colors?.reset();
    this.#cancelBackfills();
    this.#releaseActiveTailReads();
    this.#clearMissingLiveNotified();
    this.#missedWhileUnsubscribed.clear();
    this.#releaseHelpers();
    this.changed();
    this.#legacyRecovery?.release();
    for (const shell of this.#shells.values()) shell.controller.abort();
    this.#shells.clear();
    // With no viewer, a broken native stream ends the retained append lease.
    // Reconnect must not acquire bodies merely to settle an unviewed cache.
    for (const [key, live] of this.#live) {
      if (!this.#subscriptions.has(live.session)) {
        this.#live.delete(key);
        if (!this.#reports) this.publication.replyRemoved(live.session, key);
      }
    }
  }
  observe(raw: NativeSession): void {
    const id = ids.encode(raw.id), baseline = this.#baselines.get(id);
    this.changed(id);
    const changed = this.#boundary(id, raw.revert);
    if (changed) this.#reportRevertBoundary(id, raw.revert?.messageID);
    if (changed && baseline) {
      this.#baselines.set(id, {
        raw,
        cursorKey: crypto.randomUUID(),
        controller: new AbortController(),
        contexts: new Map(),
      });
    } else if (baseline) {
      replaceBaselineSession(baseline, raw);
    }
  }
  #boundary(id: string, revert: unknown, force = false): boolean {
    const key = boundaryKey(revert);
    const changed = this.#boundaries.has(id)
      ? this.#boundaries.get(id) !== key
      : key !== boundaryKey(undefined);
    this.#boundaries.set(id, key);
    if (changed || force) this.invalidate(id);
    return changed || force;
  }

  #reportRevertBoundary(
    id: string,
    boundaryID?: string,
    revert?: import("@otk/contract").RevertFact,
  ): void {
    this.#reports?.transcript(
      id,
      boundaryID
        ? {
          invalid: { kind: "tail", from: boundaryID },
          ...(revert && { state: { revert } }),
        }
        : { state: { cleared: ["revert"] } },
    );
  }

  async #revertEvent(
    id: string,
    revert: unknown,
    force: boolean,
  ): Promise<void> {
    const changed = this.#boundary(id, revert, force);
    if (!this.#reports) return;
    const boundaryID = text(record(revert).messageID);
    if (!boundaryID || !this.#subscriptions.has(id)) {
      if (changed) this.#reportRevertBoundary(id, boundaryID);
      return;
    }
    // The marker carries the cutoff, not the ordered removal IDs or original
    // prompt. Use the same native preview read as sessions.get and messages.list.
    const key = boundaryKey(revert), signal = this.#lifetime.signal;
    try {
      const raw = await this.#readSession(id, signal);
      if (raw.revert?.messageID !== boundaryID) return;
      const { revert: preview } = await revertSession(
        this.options.client(),
        raw,
        signal,
      );
      if (signal.aborted || this.#boundaries.get(id) !== key) return;
      if (changed) this.#reportRevertBoundary(id, boundaryID, preview);
      else if (preview) {
        this.#reports.transcript(id, { state: { revert: preview } });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (changed && this.#boundaries.get(id) === key) {
        this.#reportRevertBoundary(id, boundaryID);
      }
      this.options.diagnostic(error);
    }
  }
  #readSession(id: string, signal: AbortSignal): Promise<NativeSession> {
    return this.reader.client().read(
      (api) => api.session.get({ sessionID: ids.decode(id) }, { signal }),
      signal,
      "interactive",
    );
  }
  async #baseline(
    id: string,
    signal: AbortSignal,
    session?: NativeSession,
  ): Promise<Baseline> {
    ids.decode(id);
    signal.throwIfAborted();
    const existing = this.#baselines.get(id);
    if (existing) return existing;
    let owner = this.#opening.get(id);
    if (!owner) {
      const controller = new AbortController();
      const opening = {
        controller,
        users: 0,
        settled: false,
        promise: Promise.resolve(undefined as unknown as Baseline),
      };
      this.#opening.set(id, opening);
      const read = session
        ? Promise.resolve(session)
        : this.#readSession(id, controller.signal);
      opening.promise = this.#own(
        read.then((raw) => {
          controller.signal.throwIfAborted();
          if (this.#opening.get(id) !== opening) {
            throw new HarnessError(
              "cursor-stale",
              "Message baseline was retired",
            );
          }
          const value = {
            raw,
            cursorKey: crypto.randomUUID(),
            controller,
            contexts: new Map<string, MessageContext>(),
          };
          this.#baselines.set(id, value);
          this.#boundaries.set(id, boundaryKey(raw.revert));
          return value;
        }).finally(() => {
          opening.settled = true;
          if (this.#opening.get(id) === opening) this.#opening.delete(id);
        }),
      );
      owner = opening;
    }
    owner.users++;
    const selected = owner,
      combined = AbortSignal.any([
        signal,
        selected.controller.signal,
        this.#lifetime.signal,
      ]),
      gate = Promise.withResolvers<Baseline>(),
      abort = () => gate.reject(combined.reason);
    combined.addEventListener("abort", abort, { once: true });
    if (combined.aborted) abort();
    void selected.promise.then(gate.resolve, gate.reject);
    try {
      return await gate.promise;
    } finally {
      combined.removeEventListener("abort", abort);
      if (--selected.users === 0 && !selected.settled) {
        if (this.#opening.get(id) === selected) this.#opening.delete(id);
        selected.controller.abort();
      }
    }
  }
  async #mapWithHelperEdges(
    raw: NativeMessage,
    id: string,
    context: MessageContext,
    signal: AbortSignal,
    terminal = false,
    fromRecovery = false,
  ): Promise<Message | undefined> {
    const children = new Map<string, string>();
    if (
      raw.type === "assistant" && !terminal && !context.terminal &&
      !assistantSettled(raw)
    ) {
      const calls = new Set<string>();
      const live = this.#live.get(raw.id);
      for (const part of [...raw.content, ...live?.raw.content ?? []]) {
        if (part.type === "tool" && part.state.status === "running") {
          const call = mapTool(part);
          if (call.tool === "task" && !call.childSessionID) {
            calls.add(call.callID);
          }
        }
      }
      const reads = [...calls].flatMap((call) => {
        const child = this.helperEdges.child(id, raw.id, call);
        return child
          ? [child.then((child) => {
            if (child) children.set(call, child);
          })]
          : [];
      });
      if (reads.length) {
        await Promise.all(reads);
      }
    }
    signal.throwIfAborted();
    return this.#map(raw, id, context, terminal, fromRecovery, children);
  }
  #map(
    raw: NativeMessage,
    id: string,
    context: MessageContext,
    terminal = false,
    fromRecovery = false,
    children?: ReadonlyMap<string, string>,
  ): Message | undefined {
    // The retained execution outcome owns failed-idle presentation on both
    // snapshot and live paths. Do not project a second native activity record.
    if (raw.type === "idle" && raw.outcome === "failed") return;
    if (raw.type === "shell") raw = this.#acquireShell(id, raw, context);
    if (raw.type === "compaction" && raw.status === "running") {
      const current = this.#compactions.get(id);
      if (current?.id === raw.id) {
        // Compaction deltas own source just as assistant streams do. A native
        // unfinished checkpoint cannot erase that prefix or reopen its terminal.
        if (current.status !== "running") raw = current;
        else if (current.summary.startsWith(raw.summary)) {
          raw = { ...raw, summary: current.summary };
        }
      }
    }
    if (raw.type === "assistant") {
      const current = this.#live.get(raw.id);
      if (
        current && millis(current.raw.time.created) > millis(raw.time.created)
      ) {
        const keyed = (
          parts: Extract<NativeMessage, { type: "assistant" }>["content"],
        ) => {
          const ordinals = { text: 0, reasoning: 0 };
          return parts.map((part, index) =>
            [
              part.type === "tool"
                ? `tool:${part.id}`
                : part.type === "text" || part.type === "reasoning"
                ? `${part.type}:${ordinals[part.type]++}`
                : `external:${index}`,
              part,
            ] as const
          );
        };
        raw = {
          ...current.raw,
          content: [
            ...new Map([...keyed(raw.content), ...keyed(current.raw.content)])
              .values(),
          ],
        };
        context = current.context;
      }
    }
    const settled = raw.type === "assistant" &&
      (terminal || context.terminal === true || assistantSettled(raw) ||
        this.#finished.get(id)?.has(raw.id) === true);
    if (raw.type === "assistant" && !settled) {
      const current = this.#live.get(raw.id);
      if (current) {
        raw = {
          ...raw,
          content: raw.content.map((part) => {
            if (part.type !== "tool") return part;
            const retained = current.raw.content.find((p) =>
              p.type === "tool" && p.id === part.id
            );
            if (
              !retained || retained.type !== "tool" ||
              part.state.status === "completed" || part.state.status === "error"
            ) return part;
            if (
              retained.state.status === "completed" ||
              retained.state.status === "error"
            ) return retained;
            return retained.state.status === "running" &&
                part.state.status === "running"
              ? {
                ...part,
                state: { ...part.state, metadata: retained.state.metadata },
              }
              : part;
          }),
        };
      }
    }
    if (raw.type === "assistant") {
      context = this.#assistantContext(
        id,
        raw.id,
        context,
        text(record(raw.metadata).parentID),
      );
    }
    const endedParts = this.#live.get(raw.id)?.endedParts ?? new Set<string>();
    let mapped = mapMessage(
      raw,
      id,
      settled ? { ...context, terminal: true } : context,
      !this.#reports && !settled && raw.type === "assistant"
        ? (part, text, ended) =>
          this.publication.observePart(
            id,
            raw.id,
            part,
            () => ({ text }),
            ended || endedParts.has(part.id),
          )
        : undefined,
    );
    if (!mapped) return;
    if (!this.#reports) {
      mapped = this.#decorateAgent(mapped, id);
      mapped = this.#decorateHelpers(mapped, settled ? undefined : children);
    } else {
      mapped = {
        ...mapped,
        parts: mapped.parts.map((part) =>
          this.#linkHelperEdge(part, settled ? undefined : children)
        ),
      };
    }
    if (raw.type !== "assistant") return mapped;
    if (!settled && !this.#finished.get(id)?.has(raw.id)) {
      this.#live.set(raw.id, {
        session: id,
        raw: structuredClone(raw),
        context,
        endedParts,
      });
    }
    if (settled) {
      if (mapped.role === "assistant" && !isAssistantTerminal(mapped)) {
        mapped = { ...mapped, terminal: true };
      }
      this.#live.delete(raw.id);
      let finished = this.#finished.get(id);
      if (!finished) this.#finished.set(id, finished = new Map());
      // This is a replay/restart barrier, never an invented completion clock.
      const at = raw.time.completed == null
        ? finished.get(raw.id)?.at
        : millis(raw.time.completed);
      finished.set(raw.id, {
        start: millis(raw.time.created),
        ...(at === undefined ? {} : { at }),
      });
      if (!fromRecovery && !this.#reports) {
        this.publication.replyEnded(id, raw.id);
      }
      if (!fromRecovery) this.#legacyRecovery?.message(raw.id, id);
      return mapped;
    }
    return this.#reports
      ? mapped
      : this.publication.overlay(this.#fixtureResultMessage(mapped));
  }
  #fixtureResultMessage(message: Message): Message {
    const legacy = this.#legacy;
    return legacy
      ? {
        ...message,
        parts: message.parts.map((part) =>
          legacy.projectPart(part, message.role)
        ),
      }
      : message;
  }
  page(
    id: string,
    before?: string,
    signal?: AbortSignal,
    publish?: (page: MessagePage) => void,
    foreground = false,
  ): Promise<MessagePage> {
    const legacy = this.#legacy;
    if (!legacy) throw new Error("No legacy transcript fixture");
    return this.#own(
      legacy.readPage(id, signal, () =>
        this.#withBoundary(
          id,
          signal,
          (owned) =>
            this.#page(id, before, owned, publish, false, false, foreground),
        )),
    );
  }
  listFacts(
    id: string,
    before: string | undefined,
    signal: AbortSignal,
    foreground = false,
  ): Promise<MessagesListResult> {
    return this.#own(
      this.#withBoundary(
        id,
        signal,
        (owned) =>
          this.#page(
            id,
            before,
            owned,
            undefined,
            false,
            "contract",
            foreground,
          ),
      ),
    );
  }
  snapshot(
    id: string,
    before?: string,
    signal?: AbortSignal,
    scope?: FixtureSnapshotScope,
  ): Promise<MessagePage> {
    return this.#own(
      this.#withBoundary(
        id,
        signal,
        (owned) =>
          scope
            ? this.#snapshotIDs(id, scope, owned)
            : this.#page(id, before, owned, undefined, true),
      ),
    );
  }
  readSnapshotFacts(
    id: string,
    before: string | undefined,
    scope: import("@otk/contract").MessagesSnapshotInput["scope"],
    signal: AbortSignal,
  ): Promise<MessagesSnapshotResult> {
    return this.#own(this.#withBoundary(id, signal, async (owned) => {
      if (!scope) {
        return await this.#page(id, before, owned, undefined, true, "contract");
      }
      const owner = await this.#baseline(id, owned);
      owned = AbortSignal.any([owned, owner.controller.signal]);
      const items = await this.#snapshotItems(id, owner, scope, owned);
      const session = scope.bodyOnly
        ? mapSession(owner.raw)
        : await revertSession(this.options.client(), owner.raw, owned);
      owned.throwIfAborted();
      if (owner !== this.#baselines.get(id)) {
        throw new HarnessError("capture-stale", "Archive baseline changed");
      }
      return nativePageResult({
        items,
        session: { ...session, revertCommitted: this.revertCommit.latest(id) },
        replyRanges: snapshotRanges(items),
      });
    }));
  }
  readSnapshotMetadata(
    id: string,
    signal: AbortSignal,
  ): Promise<{ session: ReturnType<typeof nativePageSession> }> {
    return this.#own(this.#withBoundary(id, signal, async (owned) => {
      const owner = await this.#baseline(id, owned);
      owned.throwIfAborted();
      owner.controller.signal.throwIfAborted();
      if (owner !== this.#baselines.get(id)) {
        throw new HarnessError("capture-stale", "Archive baseline changed");
      }
      const session = nativePageSession({
        ...mapSession(owner.raw),
        revertCommitted: this.revertCommit.latest(id),
      });
      return { session };
    }));
  }
  async #snapshotIDs(
    id: string,
    scope: FixtureSnapshotScope,
    signal: AbortSignal,
  ): Promise<MessagePage> {
    ids.decode(id);
    signal.throwIfAborted();
    const owner = await this.#baseline(id, signal);
    signal = AbortSignal.any([
      signal,
      owner.controller.signal,
      this.#lifetime.signal,
    ]);
    const ownedClock = () => {
      signal.throwIfAborted();
      const clock = this.replay.clock(id);
      if (owner !== this.#baselines.get(id)) {
        throw new HarnessError("capture-stale", "Archive epoch changed");
      }
      return clock;
    };
    const from = ownedClock(),
      revisions = this.replay.revisions(id, scope.messageIDs);
    const items = scope.validate
      ? []
      : await this.#snapshotItems(id, owner, scope, signal);
    signal.throwIfAborted();
    const session = scope.validate || scope.bodyOnly
      ? mapSession(owner.raw)
      : owner.presentation ??= await revertSession(
        this.options.client(),
        owner.raw,
        signal,
      );
    const clock = ownedClock();
    const turns = legacyTurnRanges(snapshotRanges(items));
    const summaries = scope.bodyOnly
      ? {}
      : this.#legacy?.summaries?.(id, Object.keys(turns)) ?? {};
    for (const [turnID, turn] of Object.entries(turns)) {
      turn.summary = summaries[turnID];
    }
    return {
      sessionID: id,
      session: { ...session, revertCommitted: this.revertCommit.latest(id) },
      items: items.map((message) => this.#fixtureResultMessage(message)),
      from,
      clock,
      revisions: scope.validate
        ? this.replay.revisions(id, scope.messageIDs)
        : revisions,
      version: this.replay.version(id),
      older: null,
      catchup: [],
      helpers: {},
      recovering: [],
      turns,
    };
  }
  async #snapshotItems(
    id: string,
    owner: Baseline,
    scope: NativeSnapshotScope,
    signal: AbortSignal,
  ): Promise<Message[]> {
    const items: Message[] = [];
    {
      const retained = new Map<string, Message>();
      const nativeIDs: string[] = [];
      for (const messageID of scope.messageIDs) {
        signal.throwIfAborted();
        const entry = await this.requests.get(id, requestKey(messageID));
        if (entry?.outcome) {
          const order = entry.position && positionOrder(entry.position);
          retained.set(messageID, {
            ...entry.outcome,
            id: messageID,
            ...(order === undefined ? {} : { sourceOrder: order }),
          });
        } else nativeIDs.push(messageID);
      }
      signal.throwIfAborted();
      const facts = !scope.bodyOnly && nativeIDs.length
        ? await this.#facts({ sessionID: id, messages: nativeIDs }, signal)
        : undefined;
      for (const messageID of scope.messageIDs) {
        signal.throwIfAborted();
        const outcome = retained.get(messageID);
        if (outcome) {
          items.push(outcome);
          continue;
        }
        const context = scope.bodyOnly
          ? owner.contexts.get(messageID)
          : facts?.contexts[messageID];
        if (!context) {
          if (scope.bodyOnly) {
            throw new HarnessError(
              "unsupported",
              "Exact message context unavailable",
            );
          }
          throw new HarnessError(
            "capture-stale",
            "Message metadata changed during archive capture",
          );
        }
        const raw = await this.reader.get(id, messageID, signal);
        const mapped =
          !scope.bodyOnly && raw.type === "idle" && raw.outcome === "failed"
            ? (await this.#executionFailureValue(
              id,
              raw.id,
              raw.error,
              millis(raw.time.created),
              context,
              owner.raw.title,
              facts?.source.startsWith("sql") ? context.order : undefined,
              signal,
            )).message
            : mapMessage(raw, id, context);
        if (!mapped) {
          throw new HarnessError(
            "capture-stale",
            "A captured record is no longer available",
          );
        }
        items.push({ ...mapped, id: messageID });
      }
    }
    return items;
  }
  #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal,
    publish: undefined,
    snapshot: boolean,
    factsOnly: "contract",
    foreground?: boolean,
  ): Promise<MessagesListResult>;
  #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal,
    publish: undefined,
    snapshot: boolean,
    factsOnly: true,
    foreground?: boolean,
  ): Promise<V2PageFacts>;
  #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal,
    publish?: (page: MessagePage) => void,
    snapshot?: boolean,
    factsOnly?: false,
    foreground?: boolean,
  ): Promise<MessagePage>;
  async #page(
    id: string,
    before: string | undefined,
    signal: AbortSignal,
    publish?: (page: MessagePage) => void,
    snapshot = false,
    factsOnly: boolean | "contract" = false,
    foreground = false,
  ): Promise<MessagePage | V2PageFacts | MessagesListResult> {
    ids.decode(id);
    signal.throwIfAborted();
    const token = before === undefined ? undefined : decode(before);
    if (token && (!!token.snapshot !== snapshot || token.session !== id)) {
      throw new HarnessError(
        "params",
        "This continuation belongs to another transcript.",
      );
    }
    const revision = await this.requests.revision(id);
    signal.throwIfAborted();
    const contract = factsOnly === "contract";
    let baseline = this.#baselines.get(id);
    const epoch = snapshot
      ? contract ? this.#nativeArchiveKey(id) : this.#archiveEpoch(id)
      : baseline?.cursorKey;
    if (
      token &&
      (token.epoch !== epoch ||
        (!snapshot && (!baseline || token.source !== baseline.source)) ||
        token.revision !== revision)
    ) {
      throw new HarnessError(
        "cursor-stale",
        "Messages changed. Refresh messages before continuing.",
      );
    }
    const capture = contract ? undefined : this.replay.capture(id);
    if (
      !snapshot && !token && this.#subscriptions.has(id) &&
      !this.#history.has(id)
    ) {
      // The first canonical page is already the repair owner until its boundary
      // settles. Accumulate hints here instead of cancelling it with reconcile.
      this.#history.set(id, {
        pending: true,
        controller: new AbortController(),
        dirty: false,
        targets: new Set(),
        deferred: new Set(),
      });
    }
    try {
      baseline ??= snapshot
        ? {
          raw: await this.#readSession(id, signal),
          cursorKey: epoch!,
          controller: new AbortController(),
          contexts: new Map(),
        }
        : await this.#baseline(id, signal);
      const owner = baseline;
      const openTurnRevision = owner.openTurnRevision ?? 0;
      signal = AbortSignal.any([
        signal,
        owner.controller.signal,
        this.#lifetime.signal,
      ]);
      const boundary = owner.raw.revert?.messageID,
        cutoff = snapshot ? undefined : boundary,
        compatible = cutoff && !token &&
          await this.reader.supportsAnchoredPaging(id, signal),
        native = token
          ? token.native || undefined
          : (cutoff && compatible ? nativeCursor(cutoff) : undefined);
      if (token && token.cutoff !== (boundary ?? null)) {
        throw new HarnessError(
          "cursor-stale",
          "Messages changed. Refresh messages before continuing.",
        );
      }
      let pageLimit = resolveNativePageLimit(token);
      const key = !snapshot && native && pageLimit === MESSAGE_PAGE_SIZE
        ? this.#key(id, owner, native)
        : undefined;
      let cached = key ? this.#cache?.get(key) : undefined;
      const work = key && !cached ? this.#prefetch.get(key) : undefined;
      if (work) cached = await this.#joinPrefetch(work, signal);
      const isNewestTurnRead = !token && !cutoff && !snapshot;
      let page = cached?.page ??
        (cutoff && !token && !compatible
          ? await this.reader.before(
            id,
            cutoff,
            signal,
            foreground ? "foreground" : undefined,
          )
          : await this.reader.page(
            id,
            pageLimit,
            native,
            signal,
            undefined,
            foreground ? "foreground" : undefined,
          ));
      signal.throwIfAborted();
      if (isNewestTurnRead && !cached && page.next) {
        const toTurnRow = (m: NativeMessage) => ({
          id: m.id,
          type: m.type,
          syntheticSource: m.type === "synthetic"
            ? syntheticSourceFromMetadata(m.metadata)
            : undefined,
        });
        if (shouldExpandNewestTurnPage(page.items.map(toTurnRow))) {
          const extended = await this.reader.page(
            id,
            MAX_NEWEST_TURN_ROWS,
            undefined,
            signal,
            undefined,
            foreground ? "foreground" : undefined,
          );
          signal.throwIfAborted();
          if (extended.items.length > page.items.length) {
            const targetLimit = newestTurnRawLimit(
              extended.items.map(toTurnRow),
              MESSAGE_PAGE_SIZE,
              MAX_NEWEST_TURN_ROWS,
            );
            if (targetLimit >= extended.items.length) {
              page = extended;
              pageLimit = Math.max(MESSAGE_PAGE_SIZE, extended.items.length);
            } else if (await this.reader.supportsAnchoredPaging(id, signal)) {
              signal.throwIfAborted();
              const kept = extended.items.slice(-targetLimit);
              page = {
                items: kept,
                next: nativeCursor(kept[0].id),
              };
              pageLimit = targetLimit;
            } else {
              signal.throwIfAborted();
              page = await this.reader.page(
                id,
                targetLimit,
                undefined,
                signal,
                undefined,
                foreground ? "foreground" : undefined,
              );
              signal.throwIfAborted();
              pageLimit = Math.max(MESSAGE_PAGE_SIZE, page.items.length);
            }
          }
        }
      }
      const newestTurnExpanded = isNewestTurnRead &&
        pageLimit > MESSAGE_PAGE_SIZE;
      const retainedLimit = newestTurnExpanded
        ? MAX_NEWEST_TURN_ROWS
        : MESSAGE_PAGE_SIZE;
      // Source order and real-user anchoring are scalar metadata. Native control
      // rows are not fabricated prompts, even when they consume a page slot.
      const facts = cached?.facts ?? await this.#facts({
        sessionID: id,
        messages: page.items.map((m) => m.id),
        cutoff,
        foreground,
      }, signal);
      signal.throwIfAborted();
      if (snapshot) {
        if (token && token.source !== facts.source) {
          throw new HarnessError(
            "cursor-stale",
            "History source changed during archive capture",
          );
        }
      } else this.#acceptFacts(owner, facts, openTurnRevision);
      // Normalize native failures once for both read-only archives and live
      // materialization. Only the live owner may retain or announce the result.
      const failures = new Map<string, Message>();
      for (const raw of page.items) {
        if (raw.type === "idle" && raw.outcome === "failed") {
          const args = [
            id,
            raw.id,
            raw.error,
            millis(raw.time.created),
            facts.contexts[raw.id],
            owner.raw.title,
            facts.source.startsWith("sql")
              ? facts.contexts[raw.id]?.order
              : undefined,
          ] as const;
          if (!snapshot) await this.#executionFailure(...args, signal);
          const value = await this.#executionFailureValue(
            ...args,
            signal,
            snapshot,
          );
          const order = value.position && positionOrder(value.position);
          failures.set(
            raw.id,
            order === undefined
              ? value.message
              : { ...value.message, sourceOrder: order },
          );
          signal.throwIfAborted();
        }
      }
      let items: Message[] = [];
      for (const raw of page.items) {
        signal.throwIfAborted();
        const context = facts.contexts[raw.id];
        if (!context) {
          throw new HarnessError(
            "capture-stale",
            "Message metadata changed during page capture",
          );
        }
        // Reconnect can discover an in-flight compaction without its start
        // event. A page may seed an absent owner, never replace a live one.
        if (
          !snapshot && raw.type === "compaction" && raw.status === "running" &&
          !this.#compactions.has(id)
        ) this.#compactions.set(id, structuredClone(raw));
        const mapped = failures.get(raw.id) ??
          (snapshot
            ? mapMessage(raw, id, context)
            : await this.#mapWithHelperEdges(raw, id, context, signal));
        if (mapped) items.push(mapped);
      }
      items.sort(compareMessages);
      const sequence = facts.source.startsWith("sql");
      const edge = (message: Message) => ({
        created: message.time.created,
        id: message.id,
        ...(sequence ? { order: message.sourceOrder } : {}),
      });
      const compareEdge = (
        message: Message,
        boundary: { created: number; id: string; order?: number },
      ) =>
        (sequence && boundary.order !== undefined &&
            message.sourceOrder !== undefined
          ? message.sourceOrder - boundary.order
          : message.time.created - boundary.created) ||
        (message.id < boundary.id ? -1 : message.id > boundary.id ? 1 : 0);
      let upper = token?.retained;
      if (!token && cutoff) {
        upper = {
          created: facts.metadata.cutoffCreated ??
            millis((await this.reader.get(id, cutoff, signal)).time.created),
          id: cutoff,
          ...(sequence ? { order: facts.cutoffOrder } : {}),
        };
      }
      const lower = page.next && items.length
        ? edge(items.reduce((a, b) => compareEdge(a, edge(b)) < 0 ? a : b))
        : undefined;
      // Each acquisition frontier belongs to its physical index. In particular,
      // interpolation below cannot certify either a native or a clock prefix.
      const sequenced = sequence
        ? await this.requests.page(id, upper, retainedLimit + 1, "sequence")
        : [];
      const unanchored = sequence
        ? token?.unanchored
          ? { ...token.unanchored, pending: [...token.unanchored.pending] }
          : {
            before: upper && { created: upper.created, id: upper.id },
            pending: [] as string[],
            exhausted: false,
          }
        : undefined;
      let clockRows: Message[] = [];
      if (unanchored) {
        if (unanchored.pending.length) {
          clockRows = await Promise.all(unanchored.pending.map(async (key) => {
            const value = await this.requests.get(
              id,
              requestKey(key),
            );
            if (!value?.outcome) {
              throw new HarnessError(
                "cursor-stale",
                "Retained message placement changed. Refresh messages.",
              );
            }
            return value.outcome;
          }));
        } else if (!unanchored.exhausted) {
          clockRows = [
            ...await this.requests.page(
              id,
              unanchored.before,
              retainedLimit,
              "unanchored",
            ),
          ];
          unanchored.exhausted = clockRows.length < retainedLimit;
          const last = clockRows.at(-1);
          if (last) {
            unanchored.before = { created: last.time.created, id: last.id };
          }
          unanchored.pending = clockRows.map((m) => m.id);
        }
      }
      const retained = sequence
        ? [...sequenced, ...clockRows]
        : await this.requests.page(
          id,
          upper,
          retainedLimit + 1,
          "timeline",
        );
      if (!snapshot && sequence && facts.cutoffOrder !== undefined) {
        await this.requests.cutoff(id, facts.cutoffOrder);
      }
      signal.throwIfAborted();
      const nativeItems = items;
      const normalized = new Map(
        [...failures.values()].map((message) => [message.id, message]),
      );
      const candidates = [...new Map([
        ...items.filter((m) =>
          !token?.reuse || !upper || compareEdge(m, upper) < 0
        ),
        ...retained.filter((m) => !lower || compareEdge(m, lower) >= 0).map(
          (m) => {
            const recovered = normalized.get(m.id);
            if (recovered) m = { ...recovered, sourceOrder: m.sourceOrder };
            if (m.sourceOrder !== undefined) return m;
            // Place plugin-owned records between native sequence positions without
            // treating their clock as a native sequence number.
            const preceding = nativeItems.filter((n) =>
              compareEdge(n, edge(m)) <= 0
            ).at(-1);
            const following = nativeItems.find((n) =>
              compareEdge(n, edge(m)) > 0
            );
            const elapsed = m.time.created -
              (preceding?.time.created ?? m.time.created - 1);
            const remaining = (following?.time.created ?? m.time.created + 1) -
              m.time.created;
            const fraction = (elapsed + 1) / (elapsed + remaining + 2);
            const order = preceding?.sourceOrder ??
              (following?.sourceOrder === undefined
                ? undefined
                : following.sourceOrder - 1);
            return {
              ...m,
              sourceOrder: order === undefined ? undefined : order + fraction,
            };
          },
        ),
      ].map((m) => [m.id, m])).values()].sort((a, b) =>
        compareEdge(a, edge(b))
      );
      const candidateLimit = newestTurnExpanded
        ? Math.min(MAX_NEWEST_TURN_ROWS, Math.max(pageLimit, candidates.length))
        : MESSAGE_PAGE_SIZE;
      const overflow = candidates.length > candidateLimit;
      const selected = candidates.slice(-candidateLimit);
      if (unanchored) {
        const consumed = new Set(selected.map((m) => m.id));
        unanchored.pending = unanchored.pending.filter((key) =>
          !consumed.has(key)
        );
      }
      const refill = unanchored && !unanchored.pending.length &&
        !unanchored.exhausted;
      const reuse = overflow || !!refill;
      const proven = new Set([...nativeItems, ...sequenced].map((m) => m.id));
      const consumed = sequence
        ? selected.filter((m) => proven.has(m.id))
        : selected;
      const nextUpper = reuse
        ? consumed.length
          ? edge(consumed.reduce((a, b) => compareEdge(a, edge(b)) < 0 ? a : b))
          : upper
        : lower;
      items = selected.sort(compareMessages);
      const older = reuse || page.next
        ? encode({
          v: 3,
          session: id,
          epoch: snapshot ? epoch! : owner.cursorKey,
          cutoff: boundary ?? null,
          native: (reuse ? native : page.next) ?? "",
          source: facts.source,
          revision,
          ...(reuse ? { reuse: true } : {}),
          ...(reuse && pageLimit > MESSAGE_PAGE_SIZE
            ? { nativeLimit: pageLimit }
            : {}),
          ...(nextUpper ? { retained: nextUpper } : {}),
          ...(unanchored ? { unanchored } : {}),
          ...(snapshot ? { snapshot: true as const } : {}),
        })
        : null;
      const { questionTurns } = facts.metadata;
      if (snapshot) {
        const session = mapSession(owner.raw);
        const currentRevision = await this.requests.revision(id);
        signal.throwIfAborted();
        if (
          epoch !==
            (contract ? this.#nativeArchiveKey(id) : this.#archiveEpoch(id)) ||
          revision !== currentRevision
        ) {
          throw new HarnessError(
            "cursor-stale",
            "History baseline was replaced",
          );
        }
        const turnIDs = new Set(
          items.flatMap((m) =>
            m.role === "assistant" ? [m.replyTo ?? m.id] : []
          ),
        );
        const replyRanges = [...turnIDs].map((turnID) =>
          facts.metadata.boundaries.find((b) => b.turnID === turnID) ??
            { turnID, complete: false }
        );
        if (contract) {
          const aligned = alignedPageTurns(
            items,
            replyRanges,
            facts.questionSteps,
          );
          return nativePageResult({
            items,
            older: older ?? undefined,
            session: {
              ...session,
              revertCommitted: this.revertCommit.latest(id),
            },
            questionSteps: aligned.questionSteps,
            replyRanges: aligned.replyRanges,
          });
        }
        const sealed = capture!.seal();
        if (sealed.clock.seq !== capture!.from.seq) {
          throw new HarnessError(
            "capture-stale",
            "History changed during archive capture",
          );
        }
        return {
          sessionID: id,
          version: this.replay.version(id),
          from: capture!.from,
          clock: sealed.clock,
          session: {
            ...session,
            revertCommitted: this.revertCommit.latest(id),
          },
          items: items.map((message) => this.#fixtureResultMessage(message)),
          older,
          helpers: {},
          recovering: [],
          catchup: [],
          ...(questionTurns?.length ? { questionTurns } : {}),
          turns: legacyTurnRanges(replyRanges),
        };
      }
      if (!factsOnly && !this.#reports) {
        this.publication.checkpoint(id);
        items = items.map((m) =>
          this.publication.overlay(this.#fixtureResultMessage(m))
        );
      }
      const covered = new Set(items.map((m) => m.id));
      let notices: PublicFailure[] | undefined;
      if (!token) {
        const inbox = await this.reader.inbox(id, signal);
        signal.throwIfAborted();
        if (inbox.state === "unsupported") {
          notices = [{
            code: "queued-messages.unsupported",
            retry: "none",
            diagnosticID: inbox.diagnosticID,
            facts: {
              actionLabel: "Loading queued messages",
              target: { sessionID: id, label: owner.raw.title },
              reason: "Queued messages aren't available on this server.",
              origin: "session",
            },
          }];
        }
        const queued = inbox.state === "available" ? inbox.items : [];
        const nextOrder = Math.max(0, ...items.map((m) => m.sourceOrder ?? 0));
        for (
          const message of [
            ...queued.map((row, index) => {
              const context = { order: nextOrder + index + 1 };
              this.#context(owner, row.id, context);
              this.#queue(
                id,
                row.id,
                row.type,
                row as unknown as Record<string, unknown>,
                millis(row.time.created),
              );
              return inboxMessage(
                row.id,
                row as unknown as Record<string, unknown>,
                millis(row.time.created),
                id,
                context,
              );
            }),
          ]
        ) {
          covered.add(message.id);
          items = overlay(items, { op: "message.upsert", message });
        }
      }
      const currentRevision = await this.requests.revision(id);
      signal.throwIfAborted();
      if (
        owner !== this.#baselines.get(id) ||
        revision !== currentRevision
      ) throw new HarnessError("cursor-stale", "Message baseline was replaced");
      // Session notices belong to the baseline, not only its newest page.
      if (!token) owner.notices = notices;
      // A metadata observation can replace raw and clear owner.presentation
      // while previews or the final revision read are in flight. Resolve the
      // presentation and validate the revision together before returning.
      let basePresentation: NonNullable<Baseline["presentation"]>;
      for (;;) {
        while (!owner.presentation) {
          const raw = owner.raw;
          const resolved = await revertSession(
            this.reader.client(),
            raw,
            signal,
          );
          signal.throwIfAborted();
          if (raw === owner.raw) owner.presentation = resolved;
        }
        const finalRevision = await this.requests.revision(id);
        signal.throwIfAborted();
        if (
          owner !== this.#baselines.get(id) ||
          revision !== finalRevision
        ) {
          throw new HarnessError(
            "cursor-stale",
            "Retained message placement changed. Refresh messages.",
          );
        }
        if (owner.presentation) {
          basePresentation = owner.presentation;
          break;
        }
      }
      if (!token && this.#subscriptions.has(id)) {
        this.#reports?.snapshot(id, items);
      }
      const presentation = {
        ...basePresentation,
        revertCommitted: this.revertCommit.latest(id),
        ...(owner.notices
          ? {
            notices: owner.notices.map(function currentTitle(notice) {
              return {
                ...notice,
                facts: {
                  ...notice.facts,
                  target: { ...notice.facts?.target, label: owner.raw.title },
                },
              };
            }),
          }
          : {}),
      };
      if (factsOnly) {
        const prompt = currentPrompt(owner.raw, facts.metadata.prompt);
        owner.prompt = prompt;
        owner.turnAnchor = facts.metadata.turnAnchor ?? prompt?.id;
        if (
          shouldApplyOpenTurnSnapshot(
            openTurnRevision,
            owner.openTurnRevision ?? 0,
          )
        ) {
          owner.openTurn = facts.metadata.openTurn;
          if (!token) this.#seedLastTurnAssistant(owner, items);
        }
        if (contract && questionTurns?.length) {
          (owner.questionWatch ??= new QuestionTurnWatch()).seed(
            prompt?.id,
            questionTurns,
          );
        }
        if (!token) this.#seedHistory(id, page.items.at(-1)?.id);
        this.#next(id, owner, page.next);
        if (contract) {
          const aligned = alignedPageTurns(
            items,
            facts.metadata.boundaries,
            facts.questionSteps,
          );
          return nativePageResult({
            items,
            older: older ?? undefined,
            session: presentation,
            // API positions and revert event sequences are not target row order.
            revertCutoff: sequence && cutoff && facts.cutoffOrder !== undefined
              ? { boundaryID: cutoff, order: facts.cutoffOrder }
              : undefined,
            prompt,
            questionSteps: aligned.questionSteps,
            replyRanges: aligned.replyRanges,
          });
        }
        return {
          items: items.map(nativeMessageFact),
          older: older ?? undefined,
          session: presentation,
          prompt,
          questionTurns,
          turns: legacyTurnRanges(facts.metadata.boundaries),
        };
      }
      const sealed = capture!.seal(), recovering = this.recovery.snapshot(id);
      const catchup = this.publication.pageCatchup(sealed.events, recovering)
        .map((value) => {
          const event = this.#causalEvent(id, value.event);
          return event === value.event ? value : { ...value, event };
        });
      if (this.recovery.scoped(id)) {
        for (const m of items) {
          if (m.role === "assistant" && !isAssistantTerminal(m)) {
            for (const part of m.parts) {
              if (
                (part.kind === "text" || part.kind === "reasoning") &&
                part.stream &&
                this.publication.part(id, m.id, part.id)?.stream?.mode !==
                  "appendable"
              ) {
                recovering.push({
                  messageID: m.id,
                  partID: part.id,
                  generation: part.stream.generation,
                });
              }
            }
          }
        }
      }
      let latestPrompt = facts.metadata.prompt;
      let latestTurnAnchor = facts.metadata.turnAnchor ??
        facts.metadata.prompt?.id;
      let latestOpenTurn = facts.metadata.openTurn;
      for (const { event } of catchup) {
        items = overlay(items, event);
        if (event.op === "message.upsert" && isRealPrompt(event.message)) {
          latestPrompt = {
            id: event.message.id,
            agent: event.message.agent,
            model: event.message.model,
            variant: event.message.variant,
          };
          latestTurnAnchor = event.message.id;
          latestOpenTurn = event.message.id;
        } else if (
          event.op === "message.upsert" &&
          event.message.role === "assistant"
        ) {
          latestOpenTurn = event.message.replyTo ?? event.message.id;
        } else if (
          event.op === "message.upsert" &&
          event.message.role === "context" &&
          event.message.source?.kind === "opencode-v2/synthetic" &&
          event.message.parts.some((part) =>
            part.kind === "external" &&
            (part.activity?.summary?.kind === "subagent" ||
              part.activity?.summary?.kind === "subagent-failure" ||
              part.activity?.summary?.kind === "shell")
          )
        ) {
          latestTurnAnchor = event.message.id;
          latestOpenTurn = event.message.id;
        } else if (
          event.op === "message.upsert" &&
          event.message.role === "context" &&
          (event.message.source?.kind === "opencode-v2/idle" ||
            event.message.source?.kind === "opencode-v2/compaction" ||
            event.message.source?.kind === "opencode-v2/agent-switched" ||
            event.message.source?.kind === "opencode-v2/model-switched" ||
            event.message.source?.kind === "opencode-v2/location-switched")
        ) {
          latestOpenTurn = undefined;
        }
        if (
          !cutoff && event.op === "session.selection" &&
          latestPrompt
        ) latestPrompt = mergePromptSelection(latestPrompt, event.selection);
      }
      items = items.filter((m) => covered.has(m.id)).map((m) =>
        referenced(m, m.id)
      );
      const turnIDs = [
        ...new Set(
          items.flatMap((m) =>
            m.role === "assistant" ? [m.replyTo ?? m.id] : []
          ),
        ),
      ];
      const result: MessagePage = {
        sessionID: id,
        version: this.replay.version(id),
        from: capture!.from,
        clock: sealed.clock,
        session: presentation,
        items: items.map((message) => this.#fixtureResultMessage(message)),
        older,
        prompt: currentPrompt(owner.raw, latestPrompt),
        catchup,
        helpers: {},
        recovering,
        ...(questionTurns?.length ? { questionTurns } : {}),
        turns: Object.fromEntries(
          turnIDs.map(
            (turnID) => [turnID, {
              boundary: facts.metadata.boundaries.find((b) =>
                b.turnID === turnID
              ) ?? { turnID, complete: false },
            }],
          ),
        ),
      };
      for (const m of items) {
        for (const p of m.parts) {
          if (p.kind === "tool" && p.call.childSessionID) {
            result.helpers[p.call.childSessionID] = this.#helperSummary(
              p.call.childSessionID,
            );
          }
        }
      }
      // Live selection events may update the baseline, never a published page.
      owner.prompt = result.prompt && { ...result.prompt };
      owner.turnAnchor = latestTurnAnchor ?? owner.prompt?.id;
      owner.openTurn = latestOpenTurn;
      if (!token) this.#seedLastTurnAssistant(owner, items);
      if (questionTurns?.length) {
        (owner.questionWatch ??= new QuestionTurnWatch()).seed(
          result.prompt?.id,
          questionTurns,
        );
      }
      const summaries = this.#legacy?.summaries?.(id, turnIDs) ?? {};
      for (const [turnID, turn] of Object.entries(result.turns)) {
        turn.summary = summaries[turnID];
      }
      signal.throwIfAborted();
      publish?.(result);
      if (page.items.length && !signal.aborted) {
        this.#legacy?.requestTranscriptCoverage?.(
          id,
          foreground ? "attention" : "background",
        );
      }
      if (!snapshot && !token) this.#seedHistory(id, page.items.at(-1)?.id);
      this.#next(id, owner, page.next);
      return result;
    } finally {
      capture?.release();
    }
  }
  async #readTailPage(
    id: string,
    reader: Messages,
    cutoff: string | undefined,
    signal: AbortSignal,
  ): Promise<NativeMessage[]> {
    const compatible = cutoff !== undefined &&
      await reader.supportsAnchoredPaging(id, signal);
    if (cutoff !== undefined && !compatible) {
      const page = await reader.before(id, cutoff, signal);
      return page.items.slice(-RECONNECT_TAIL_BACKFILL_LIMIT);
    }
    const page = await reader.page(
      id,
      RECONNECT_TAIL_BACKFILL_LIMIT,
      cutoff !== undefined ? nativeCursor(cutoff) : undefined,
      signal,
    );
    return page.items;
  }
  /** Additive, fenced bounded tail reconciliation for active or missed-event
   * root holds. Never emits destructive snapshots onto a live SSE stream. */
  reconcileActiveHold(id: string, active: boolean): void {
    const client = this.#activeClient();
    if (!client || client.signal.aborted) return;
    const reports = this.#reports;
    if (
      !reports || !this.#subscriptions.has(id) ||
      this.#activeTailReads.has(id)
    ) return;
    if (
      !shouldReconcileRootHold({
        isHelperChild: false,
        active,
        missedEvents: this.#missedWhileUnsubscribed.has(id),
        hasLive: this.#hasLive(id),
        snapshotted: reports.snapshotted(id),
      })
    ) return;
    const startEpoch = this.#liveEventEpoch.get(id) ?? 0;
    const controller = new AbortController();
    this.#activeTailReads.set(id, controller);
    const signal = AbortSignal.any([
      controller.signal,
      client.signal,
      this.#lifetime.signal,
    ]);
    const reader = new Messages(() => client);
    void this.#own((async () => {
      try {
        const rawSession = await client.read(
          (api) => api.session.get({ sessionID: ids.decode(id) }, { signal }),
          signal,
          "interactive",
        );
        await this.#baseline(id, signal, rawSession);
        const cutoff = rawSession.revert?.messageID;
        const rows = await this.#readTailPage(id, reader, cutoff, signal);
        const facts = await this.#facts(
          {
            sessionID: id,
            messages: rows.map((r) => r.id),
            cutoff,
          },
          signal,
          reader,
        );
        if (
          signal.aborted || !this.#subscriptions.has(id) ||
          reports.snapshotted(id)
        ) return;
        for (const raw of rows) {
          const rowEpoch = this.#liveEventEpoch.get(id) ?? 0;
          if (
            rowEpoch !== startEpoch &&
            (this.#live.has(raw.id) || this.#finished.get(id)?.has(raw.id))
          ) continue;
          const context = facts.contexts[raw.id];
          if (!context) continue;
          const message = await this.#mapWithHelperEdges(
            raw,
            id,
            context,
            signal,
          );
          if (
            signal.aborted || !this.#subscriptions.has(id) ||
            reports.snapshotted(id)
          ) return;
          // Mapping itself records live/finished ownership. Only a live event
          // during this row's await can supersede a previously unowned row.
          const mappedEpoch = this.#liveEventEpoch.get(id) ?? 0;
          if (
            mappedEpoch !== startEpoch && mappedEpoch !== rowEpoch &&
            (this.#live.has(raw.id) || this.#finished.get(id)?.has(raw.id))
          ) continue;
          if (message) {
            this.#rememberAnchor(id, raw.id);
            this.#publish(id, { op: "message.upsert", message });
          }
        }
        this.#missedWhileUnsubscribed.delete(id);
      } catch (error) {
        if (signal.aborted) return;
        if (isRecoverableBackfillError(error)) {
          this.#lastAnchor.delete(id);
          if (this.#subscriptions.has(id)) {
            this.#publish(id, { op: "stream.reconcile" });
          }
          return;
        }
        this.options.diagnostic(error);
      } finally {
        if (this.#activeTailReads.get(id) === controller) {
          this.#activeTailReads.delete(id);
        }
      }
    })());
  }
  /** Snapshot backfill is staged until the stream's reconnect commit. */
  resync(
    client: V2Client,
    signal: AbortSignal,
    activeSessionIDs?: ReadonlySet<string>,
  ): () => Promise<void> {
    this.#client = client;
    const plans = planReconnectBackfills({
      subscriptions: this.#subscriptions,
      live: this.#live.values(),
      anchors: this.#lastAnchor,
      activeSessionIDs,
    });
    const reader = new Messages(() => client);
    signal.throwIfAborted();
    return async () => {
      signal.throwIfAborted();
      this.invalidate(undefined, true);
      const parentSignal = signal;
      const completed = new Set<string>();
      const reconcileNeeded = new Set<string>();
      for (const plan of plans) {
        const { id } = plan;
        if (!this.#subscriptions.has(id)) continue;
        const controller = new AbortController(),
          signal = AbortSignal.any([
            parentSignal,
            controller.signal,
            this.#lifetime.signal,
          ]);
        this.#backfills.set(id, controller);
        try {
          const rawSession = await client.read(
              (api) =>
                api.session.get({ sessionID: ids.decode(id) }, { signal }),
              signal,
              "interactive",
            ),
            cutoff = rawSession.revert?.messageID;
          this.#boundaries.set(id, boundaryKey(rawSession.revert));
          const backfill: Message[] = [];
          const publishRows = async (rows: NativeMessage[]) => {
            const facts = await this.#facts(
              {
                sessionID: id,
                messages: rows.map((r) => r.id),
                cutoff,
              },
              signal,
              reader,
            );
            signal.throwIfAborted();
            for (const raw of rows) {
              const context = facts.contexts[raw.id];
              if (!context) continue;
              const live = this.#live.get(raw.id);
              if (live) live.context = context;
              const message = await this.#mapWithHelperEdges(
                raw,
                id,
                context,
                signal,
              );
              if (message) {
                this.#rememberAnchor(id, raw.id);
                if (this.#reports) backfill.push(message);
                else this.#publish(id, { op: "message.upsert", message });
              }
            }
          };
          if (plan.mode === "from") {
            const { start } = plan;
            if (await reader.supportsAnchoredPaging(id, signal)) {
              try {
                const first = await reader.get(id, start, signal);
                await publishRows([first]);
                let cursor: string | undefined = nativeForwardCursor(start);
                do {
                  const page = await reader.forward(id, cursor, signal);
                  await publishRows(page.items);
                  cursor = page.next;
                } while (cursor);
              } catch (error) {
                const missingSession = error instanceof V2MissingSession ||
                  (error instanceof HarnessError && error.code === "session") ||
                  (error instanceof OperationFailure &&
                    error.code === "session");
                if (
                  !controller.signal.aborted &&
                  isRecoverableBackfillError(error) && !missingSession
                ) {
                  this.#lastAnchor.delete(id);
                  backfill.length = 0;
                  await publishRows(
                    await this.#readTailPage(id, reader, cutoff, signal),
                  );
                } else {
                  throw error;
                }
              }
            } else {
              let cursor: string | undefined;
              do {
                const page = await reader.page(id, SCAN_ROWS, cursor, signal),
                  index = page.items.findIndex((r) => r.id === start);
                await publishRows(
                  index < 0 ? page.items : page.items.slice(index),
                );
                if (index >= 0) break;
                cursor = page.next;
              } while (cursor);
            }
          } else {
            await publishRows(
              await this.#readTailPage(id, reader, cutoff, signal),
            );
          }
          if (this.#reports) {
            this.#reports.snapshot(id, backfill);
            completed.add(id);
          }
        } catch (error) {
          if (controller.signal.aborted) {
            parentSignal.throwIfAborted();
            this.#lifetime.signal.throwIfAborted();
            continue;
          }
          if (isRecoverableBackfillError(error)) {
            this.#lastAnchor.delete(id);
            if (this.#reports) reconcileNeeded.add(id);
            else this.#publish(id, { op: "stream.reconcile" });
            continue;
          }
          throw error;
        } finally {
          if (this.#backfills.get(id) === controller) {
            this.#backfills.delete(id);
          }
        }
      }
      signal.throwIfAborted();
      // Epoch rebinding resets the append baseline. Checkpoint full source
      // before buffered or live suffixes can resume in that new generation.
      for (const id of this.#subscriptions) {
        if (!this.#reports) this.publication.checkpoint(id);
        else if (!completed.has(id)) {
          this.#reports.snapshot(
            id,
            [],
            reconcileNeeded.has(id) ? true : undefined,
          );
        }
      }
    };
  }
  /** Durable delivery order is the native position authority for ephemeral
   * observations: the first durable event of the session aggregate after an
   * observation proves its exact predecessor sequence. */
  async #advance(id: string, seq: number): Promise<void> {
    this.#watermarks.delete(id);
    this.#watermarks.set(id, seq);
    if (this.#watermarks.size > 4096) {
      this.#watermarks.delete(this.#watermarks.keys().next().value!);
    }
    const pending = this.#anchors.get(id);
    if (!pending) return;
    this.#anchors.delete(id);
    const after = seq - 1;
    for (const requestID of pending) {
      const value = await this.requests.get(id, requestID);
      if (!value?.outcome || !value.position) continue;
      const position: RequestPosition = value.position.after === after
        ? { ...value.position, basis: "stream" }
        : { after, rank: 0, basis: "stream" };
      const placed = await this.requests.put({ ...value, position });
      this.#announce(id, value.outcome, placed);
    }
  }
  /** Submission failures have no native message; reuse plugin-owned retention,
   * page merging and live publication rather than a second session error store. */
  async failure(
    message: Message,
    parent: AbortSignal = this.#lifetime.signal,
  ): Promise<void> {
    const signal = AbortSignal.any([parent, this.#lifetime.signal]);
    const key = requestKey(message.id);
    const previous = await this.requests.get(message.sessionID, key);
    signal.throwIfAborted();
    await this.#observe(
      message.sessionID,
      key,
      message,
      previous,
      undefined,
      signal,
    );
  }
  async submission(
    sessionID: string,
    messageID: string,
    origin: RequestOrigin = "composer",
  ): Promise<void> {
    await this.requests.submission(sessionID, messageID, origin);
  }
  /** Execution errors can precede any assistant. Their native idle boundary
   * supplies the exact preceding prompt through the existing scalar facts owner. */
  async executionFailure(
    event: V2Event,
    label?: string,
    parent: AbortSignal = this.#lifetime.signal,
  ): Promise<PublicFailure | undefined> {
    if (
      event.type !== "session.execution.failed" ||
      typeof event.data.sessionID !== "string"
    ) return;
    const signal = AbortSignal.any([parent, this.#lifetime.signal]);
    signal.throwIfAborted();
    const id = ids.encode(event.data.sessionID);
    const nativeID = event.id?.replace(/^evt_/, "msg_");
    let context: MessageContext | undefined;
    let nativeOrder: number | undefined;
    if (event.id) {
      try {
        const facts = await this.#facts(
          { sessionID: id, messages: [nativeID!] },
          signal,
        );
        signal.throwIfAborted();
        context = facts.contexts[nativeID!];
        if (facts.source.startsWith("sql")) nativeOrder = context?.order;
      } catch (error) {
        signal.throwIfAborted();
        this.options.diagnostic(error);
      }
    }
    // Resolve the native turn before the first publication, so the same failure
    // never has a transient standalone and then a turn-attached identity.
    signal.throwIfAborted();
    const message = await this.#executionFailure(
      id,
      nativeID,
      event.data.error,
      event.created ?? Date.now(),
      context,
      label,
      nativeOrder,
      signal,
    );
    const part = message.parts[0];
    return part.kind === "external" ? part.failure : undefined;
  }
  #executionFailure(
    id: string,
    nativeID: string | undefined,
    error: unknown,
    created: number,
    context: MessageContext | undefined,
    label?: string,
    nativeOrder?: number,
    signal = this.#lifetime.signal,
  ): Promise<Message> {
    signal.throwIfAborted();
    const key = `${id}/${nativeID ?? crypto.randomUUID()}`;
    const pending = this.#executionFailures.get(key);
    if (pending) {
      if (!context?.replyTo) return pending;
      return pending.then(() => {
        signal.throwIfAborted();
        return this.#executionFailure(
          id,
          nativeID,
          error,
          created,
          context,
          label,
          nativeOrder,
          signal,
        );
      });
    }
    const work = this.#materializeExecutionFailure(
      id,
      nativeID,
      error,
      created,
      context,
      label,
      nativeOrder,
      signal,
    )
      .finally(() => this.#executionFailures.delete(key));
    this.#executionFailures.set(key, work);
    return work;
  }
  async #materializeExecutionFailure(
    id: string,
    nativeID: string | undefined,
    error: unknown,
    created: number,
    context: MessageContext | undefined,
    label?: string,
    nativeOrder?: number,
    signal = this.#lifetime.signal,
  ): Promise<Message> {
    const value = await this.#executionFailureValue(
      id,
      nativeID,
      error,
      created,
      context,
      label,
      nativeOrder,
      signal,
    );
    if (value.message !== value.previous?.outcome) {
      await this.#observe(
        id,
        value.key,
        value.message,
        value.previous,
        value.position,
        signal,
      );
      if (value.previous?.outcome) {
        const part = value.message.parts.find((part) =>
          part.kind === "external" && part.failure
        );
        if (part?.kind === "external" && part.failure) {
          this.options.recoveredFailure?.(id, part.failure);
        }
      }
    }
    return value.message;
  }
  /** Construction may read existing identity/position, but never acquires live
   * publication, retention, watermarks or a sequence probe for an archive. */
  async #executionFailureValue(
    id: string,
    nativeID: string | undefined,
    error: unknown,
    created: number,
    context: MessageContext | undefined,
    label?: string,
    nativeOrder?: number,
    signal = this.#lifetime.signal,
    estimateRank = false,
  ) {
    signal.throwIfAborted();
    const diagnosticID = nativeID
      ? `execution:${nativeID.replace(/^msg_/, "evt_")}`
      : crypto.randomUUID();
    const key = `failure:${diagnosticID}`;
    const previous = await this.requests.get(id, key);
    signal.throwIfAborted();
    const parent =
      previous?.outcome?.role === "context" && previous.outcome.replyTo ||
      context?.replyTo;
    const origin = parent
      ? await this.requests.submittedOrigin(id, parent)
      : undefined;
    signal.throwIfAborted();
    if (previous?.outcome) {
      const known = previous.outcome;
      const missingOrigin = origin &&
        known.parts.some((part) =>
          part.kind === "external" &&
          part.failure?.diagnosticID === diagnosticID &&
          !part.failure.facts?.origin
        );
      const missingParent = known.role === "context" && !known.replyTo &&
        context?.replyTo;
      const missingStatus = known.role === "context" && !known.runStatus;
      const message = missingOrigin || missingParent ||
          missingStatus || known.role === "context" && !known.outcomeTime
        ? {
          ...known,
          ...(known.role === "context" && !known.outcomeTime
            ? { outcomeTime: outcomeTime({ error: known.time.created }) }
            : {}),
          ...(missingParent ? { replyTo: missingParent } : {}),
          parts: missingOrigin
            ? known.parts.map((part) =>
              part.kind === "external" &&
                part.failure?.diagnosticID === diagnosticID &&
                !part.failure.facts?.origin
                ? {
                  ...part,
                  failure: {
                    ...part.failure,
                    facts: { ...part.failure.facts, origin },
                  },
                }
                : part
            )
            : known.parts,
        }
        : known;
      if (message.role === "context" && message !== known) {
        const part = message.parts.find((part) =>
          part.kind === "external" &&
          part.failure?.diagnosticID === diagnosticID
        );
        if (part?.kind === "external" && part.failure) {
          message.runStatus = {
            state: "failed",
            turnID: message.replyTo ?? message.id,
            at: message.time.created,
            cause: part.failure.facts?.reason ?? "Native execution failed",
            failure: part.failure,
          };
        }
      }
      return {
        key,
        previous,
        message,
        position: previous.position,
      };
    }
    const message = requestFailureRecord(
      id,
      {
        code: "native.execution",
        retry: "none",
        diagnosticID,
        facts: {
          ...this.reader.client().failureFacts(error),
          actionLabel: "Running session",
          ...(origin ? { origin } : {}),
          target: { sessionID: id, label },
          outcome: "rejected",
        },
      },
      created,
      context?.replyTo,
    );
    const after = nativeOrder === undefined ? undefined : nativeOrder - 1;
    return {
      key,
      previous,
      message,
      position: after === undefined ? undefined : {
        after,
        rank: estimateRank ? await this.requests.rank(id, after) : 0,
        basis: "stream" as const,
      },
    };
  }
  async #observe(
    id: string,
    requestID: string,
    outcome: Message,
    previous: import("./request-retention.ts").RetainedRequest | undefined,
    nativePosition?: RequestPosition,
    signal = this.#lifetime.signal,
  ): Promise<void> {
    signal.throwIfAborted();
    const value = { ...previous, id: requestID, sessionID: id, outcome };
    const settled = previous?.outcome && previous.position &&
      previous.position.basis !== "pending";
    const known = this.#watermarks.get(id);
    if (settled || nativePosition || known !== undefined) {
      // A redelivered settlement keeps its first proven position.
      const position = settled ? previous.position! : nativePosition ?? {
        after: known!,
        rank: 0,
        basis: "stream" as const,
      };
      const placed = await this.requests.put({ ...value, position });
      signal.throwIfAborted();
      this.#announce(id, outcome, placed);
      return;
    }
    // Retained before any probe, so an interrupted resolution keeps the record.
    await this.requests.put({
      ...value,
      position: { after: null, rank: 0, basis: "pending" },
    });
    let seq: number | undefined;
    try {
      seq = await this.#sequence(id, undefined, signal);
    } catch (error) {
      signal.throwIfAborted();
      this.options.diagnostic(error);
    }
    signal.throwIfAborted();
    const position: RequestPosition = seq === undefined
      ? { after: null, rank: 0, basis: "clock" }
      : { after: seq, rank: 0, basis: "lookup" };
    const placed = await this.requests.put({ ...value, position });
    signal.throwIfAborted();
    const pending = this.#anchors.get(id) ?? [];
    this.#anchors.set(id, [...pending, requestID]);
    this.#announce(id, outcome, placed);
  }
  /** Native revert authority: observations after a committed boundary are
   * discarded with the native messages and inbox rows at or after it. */
  async #revertObservations(
    id: string,
    type: string,
    messageID: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (type === "session.revert.cleared") await this.requests.cutoff(id, null);
    if (type === "session.revert.staged" && messageID) {
      let seq: number | undefined;
      try {
        seq = await this.#sequence(id, messageID, signal);
      } catch (error) {
        signal.throwIfAborted();
        this.options.diagnostic(error);
      }
      signal.throwIfAborted();
      await this.requests.cutoff(id, seq ?? null);
    }
    if (type === "session.revert.committed") {
      const from = await this.requests.cutoff(id);
      if (from !== undefined) await this.requests.retire(id, from);
      await this.requests.cutoff(id, null);
    }
  }
  #confirmRevert(id: string, event: V2Event): void {
    const boundaryID = text(event.data.to), at = event.created;
    if (!boundaryID || at === undefined) return;
    const latest = this.revertCommit.latest(id);
    if (
      latest && (at < latest.at ||
        (at === latest.at && boundaryID === latest.boundaryID))
    ) return;
    const fact = { boundaryID, at };
    this.#revertCommits.set(id, fact);
    this.#publish(id, { op: "session.revert.committed", ...fact });
  }
  async #sequence(
    id: string,
    messageID: string | undefined,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    signal.throwIfAborted();
    const input = {
      sessionID: id,
      ...(messageID === undefined ? {} : { messageID }),
    };
    return await this.options.sequence?.(input, signal);
  }
  #announce(id: string, outcome: Message, position: RequestPosition): void {
    if (!this.#subscriptions.has(id) || this.#lifetime.signal.aborted) return;
    const baseline = this.#baselines.get(id);
    // API pages order by native clocks; their live counters are page-local.
    const order = baseline?.source?.startsWith("api")
      ? (baseline.order ?? 0) + 0.5
      : positionOrder(position);
    this.#publish(id, {
      op: "message.upsert",
      message: order === undefined
        ? outcome
        : { ...outcome, sourceOrder: order },
    });
  }
  async deleted(
    id: string,
    current: () => boolean = () => true,
  ): Promise<void> {
    this.#archiveBoundaries.delete(id);
    this.#legacy?.publication.sessionEnded(id, "deleted");
    this.#revertCommits.delete(id);
    this.#anchors.delete(id);
    this.#watermarks.delete(id);
    await this.helperEdges.retire(id);
    await this.requests.remove(id);
    if (!current()) return;
    this.release(id);
    this.#legacy?.publication.invalidate(id);
  }
  #emitShell(
    id: string,
    nativeID: string,
    event: V2Event,
    context: MessageContext,
    found?: ShellMessage,
  ): void {
    const shell = record(event.data.shell),
      previous = this.#shells.get(String(shell.id));
    this.#retireShellLookup(`${id}/${shell.id}`);
    let raw = found ?? {
      id: nativeID,
      type: "shell",
      shellID: shell.id,
      command: shell.command,
      status: shell.status,
      metadata: previous?.raw.metadata ??
        (record(shell.metadata).background === true
          ? { ...event.metadata, background: true }
          : event.metadata),
      time: {
        created:
          (previous?.raw.time.created ?? millis(record(shell.time).started)) ||
          event.created || Date.now(),
        ...(event.type.endsWith("ended")
          ? { completed: event.created ?? Date.now() }
          : {}),
      },
      ...(event.data.output ? { output: event.data.output } : {}),
      exit: shell.exit,
    } as ShellMessage;
    if (
      found && event.type.endsWith("ended") &&
      found.time.completed === undefined
    ) {
      raw = {
        ...found,
        status: shell.status as typeof found.status,
        time: { ...found.time, completed: event.created ?? Date.now() },
        ...(event.data.output
          ? { output: event.data.output as typeof found.output }
          : {}),
        ...(typeof shell.exit === "number" ? { exit: shell.exit } : {}),
      };
    }
    const message = this.#map(raw, id, context);
    if (message) this.#publish(id, { op: "message.upsert", message });
    this.changed(id);
  }
  #findShell(id: string, shellID: string, event: V2Event): void {
    const key = `${id}/${shellID}`, previous = this.#shellLookups.get(key);
    if (previous) {
      previous.event = event;
      return;
    }
    const controller = new AbortController(),
      work = { session: id, event, controller };
    this.#shellLookups.set(key, work);
    const signal = AbortSignal.any([
      controller.signal,
      this.#lifetime.signal,
      this.reader.client().signal,
    ]);
    void this.#own(
      (async () => {
        let cursor: string | undefined;
        do {
          const page = await this.reader.page(
            id,
            SCAN_ROWS,
            cursor,
            signal,
            "shell",
          );
          signal.throwIfAborted();
          const raw = page.items.find((
            m,
          ): m is Extract<NativeMessage, { type: "shell" }> =>
            m.type === "shell" && m.shellID === shellID
          );
          if (raw) {
            const facts = await this.#facts({
              sessionID: id,
              messages: [raw.id],
            }, signal);
            signal.throwIfAborted();
            const context = facts.contexts[raw.id];
            if (!context) {
              this.#repairHistory(id);
              return;
            }
            this.#emitShell(id, raw.id, work.event, context, raw);
            return;
          }
          cursor = page.next;
          // A shell lookup releases every bounded page and yields between chunks.
          if (cursor) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
        } while (cursor);
        this.#repairHistory(id);
      })().catch((error) => {
        if (!signal.aborted) {
          this.options.diagnostic(error);
          this.#repairHistory(id);
        }
      }).finally(() => {
        if (this.#shellLookups.get(key) === work) {
          this.#shellLookups.delete(key);
        }
      }),
    );
  }
  async event(
    event: V2Event,
    parent?: AbortSignal,
  ): Promise<void> {
    const lifetime = this.#lifetime.signal;
    const signal = parent ? AbortSignal.any([parent, lifetime]) : lifetime;
    try {
      parent?.throwIfAborted();
      await this.#event(event, signal);
    } catch (error) {
      parent?.throwIfAborted();
      const sid = text(event.data.sessionID);
      if (sid && sid !== "global") this.#repairHistory(ids.encode(sid));
      throw error;
    }
  }
  /** Native body changes can bypass the offscreen transcript projector. */
  #observeArchiveEvent(id: string, event: V2Event): void {
    const { type, data } = event;
    const sourceID = event.id?.replace(/^evt_/, "msg_");
    const messageID = type === "session.message.content.updated"
      ? text(data.messageID)
      : /^session\.(step|text|reasoning|tool)\./.test(type)
      ? text(data.assistantMessageID)
      : type === "session.inbox.delivered" ||
          type === "session.inbox.cancelled" ||
          type === "session.inbox.delivery.changed"
      ? text(data.inboxID)
      : type.startsWith("session.compaction.")
      ? this.#compactionID(id, event, sourceID)
      : type === "session.shell.ended"
      ? this.#shellRecords.get(id)?.get(text(record(data.shell).id) ?? "")
        ?.messageID
      : undefined;
    if (messageID) {
      if (this.#reports) this.#reports.transcript(id, { changed: [messageID] });
      else this.replay.observeWitness(id, messageID);
    } else if (
      this.#reports &&
      /^session\.(step\.|tool\.(called|success|failed)$|usage\.updated|compaction\.|inbox\.(delivered|delivery\.changed))/
        .test(type)
    ) {
      this.#reports.transcript(id, { changed: [] });
    }
  }
  #compactionID(id: string, event: V2Event, sourceID?: string) {
    const known = this.#compactions.get(id);
    return text(event.data.inputID) ??
      (event.type.endsWith("started")
        ? sourceID
        : known?.status === "running" || event.type.endsWith("failed")
        ? known?.id ?? sourceID
        : sourceID);
  }
  async #event(event: V2Event, signal: AbortSignal): Promise<void> {
    if (event.type === "agent.updated" || event.type === "config.updated") {
      this.colors?.reset(event.location?.directory);
    }
    const d = event.data,
      sid = text(d.sessionID) ?? text(record(d.form).sessionID);
    if (!sid || sid === "global") return;
    const id = ids.encode(sid);
    if (event.type === "session.message.content.updated") {
      const messageID = text(d.messageID);
      if (messageID) {
        if (this.#reports) {
          this.#reports.transcript(id, {
            invalid: { kind: "edit", from: messageID },
          });
        } else this.#legacy?.heldRepair?.(id, { kind: "message", messageID });
      }
    } else if (
      event.type === "session.revert.staged" ||
      event.type === "session.revert.committed"
    ) {
      if (!this.#reports) {
        this.#legacy?.heldRepair?.(id, {
          kind: "revert",
          boundaryID: text(record(d.revert).messageID) ?? text(d.messageID),
        });
      }
    } else if (event.type.startsWith("session.compaction.")) {
      this.#compactionRepair(id, event.type);
    }
    // Capture execution identity before the viewer/coverage fences. A helper
    // can start or settle while no transcript body is acquired.
    const assistant = text(d.assistantMessageID), call = text(d.id);
    if (assistant) {
      if (event.type === "session.tool.progress" && call) {
        await this.helperEdges.observe(id, assistant, call, d.metadata);
      } else if (
        (event.type === "session.tool.success" ||
          event.type === "session.tool.failed") && call
      ) await this.helperEdges.retire(id, assistant, call);
      else if (
        event.type === "session.step.ended" ||
        event.type === "session.step.failed"
      ) await this.helperEdges.retire(id, assistant);
    }
    if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    ) {
      await this.helperEdges.retire(id);
    }
    const sequence = sessionEventSequence(event, sid);
    const coveredSeq = this.#history.get(id)?.coveredSeq;
    const covered = coveredSeq !== undefined &&
      sequence !== undefined && sequence <= coveredSeq &&
      knownSessionEvent(event.type);
    if (!covered) this.#observeArchiveEvent(id, event);
    if (!covered && sequence !== undefined) await this.#advance(id, sequence);
    // Inbox cancellation retires a synthetic row, not a durable message body.
    if (
      event.type === "session.inbox.cancelled" && typeof d.inboxID === "string"
    ) {
      this.#queued.get(id)?.delete(d.inboxID);
      this.#publish(id, { op: "message.remove", messageID: d.inboxID });
      this.changed(id);
      return;
    }
    if (
      event.type === "session.inbox.delivery.changed" &&
      typeof d.inboxID === "string" &&
      (d.delivery === "queue" || d.delivery === "steer")
    ) {
      if (covered) this.#observeArchiveEvent(id, event);
      const nativeID = d.inboxID;
      const delivery = d.delivery;
      const existing = this.#queued.get(id)?.get(nativeID);
      if (existing?.item) {
        existing.item = applyInboxDeliveryChange(existing.item, delivery);
        if (this.#subscriptions.has(id)) {
          this.#publish(id, {
            op: "message.upsert",
            message: inboxMessage(
              nativeID,
              existing.item,
              existing.created ?? event.created ?? Date.now(),
              id,
              this.#liveContext(id, nativeID, sequence),
            ),
          });
        }
        this.changed(id);
        return;
      }
      this.changed(id);
      if (!this.#subscriptions.has(id)) return;
      await this.#own(this.#withBoundary(
        id,
        this.#client?.signal ?? signal,
        (refreshSignal) =>
          this.#refreshInboxItem(id, nativeID, refreshSignal, sequence),
      ));
      return;
    }
    if (covered) {
      // A canonical native checkpoint already contains this durable fact.
      // Delayed stream starts must not regress a repaired terminal record.
      // A body checkpoint does not carry the native revert commit's cause.
      if (event.type === "session.revert.committed") {
        this.#confirmRevert(id, event);
      }
      return;
    }
    if (
      this.#reports &&
      /^session\.execution\.(succeeded|interrupted|failed)$/.test(event.type)
    ) {
      this.#reports.activity(id, {
        state: "ended",
        outcome: event.type.endsWith("failed")
          ? "error"
          : event.type.endsWith("interrupted")
          ? "aborted"
          : "idle",
        at: event.created,
      });
    } else if (event.type === "session.execution.succeeded") {
      this.publication.sessionEnded(id, "idle");
    } else if (event.type === "session.execution.interrupted") {
      this.publication.sessionEnded(id, "aborted");
    } else if (event.type === "session.execution.failed") {
      this.publication.sessionEnded(id, "error");
    }
    if (/^(permission\.|form\.)/.test(event.type)) {
      // Already-delivered native facts are retained even without a viewer. This
      // never reads unviewed bodies or performs a population inventory scan.
      const request = event.type === "form.created" ? record(d.form) : d,
        requestID = text(d.requestID) ?? text(request.id);
      if (!requestID) return;
      const previous = await this.requests.get(id, requestID);
      signal.throwIfAborted();
      if (event.type === "permission.asked" || event.type === "form.created") {
        await this.requests.observe({ id: requestID, sessionID: id, request });
      } else if (
        ["permission.replied", "form.replied", "form.cancelled"].includes(
          event.type,
        )
      ) {
        const replyTo = event.type === "permission.replied"
          ? this.#activeTurnReplyTo(
            id,
            event,
            assistant,
            previous?.outcome?.role === "context"
              ? previous.outcome.replyTo
              : undefined,
          )
          : undefined;
        await this.#observe(
          id,
          requestID,
          requestOutcome(event, id, requestID, previous?.request, replyTo),
          previous,
          undefined,
          signal,
        );
      }
      return;
    }
    if (/^session\.(tool\.|execution\.)/.test(event.type)) {
      this.#requestHelper(id, true);
    }
    if (event.type === "session.retry.scheduled" && event.id) {
      const live = assistant ? this.#live.get(assistant) : undefined;
      const previous = await this.requests.get(id, `record:${event.id}`);
      const outcome = lifecycleRecord(
        event,
        id,
        this.#activeTurnReplyTo(
          id,
          event,
          assistant,
          previous?.outcome?.role === "context"
            ? previous.outcome.runStatus?.turnID
            : undefined,
        ),
      );
      await this.#observe(
        id,
        outcome.id,
        outcome,
        previous,
        undefined,
        signal,
      );
      if (live) {
        live.raw.retry = {
          attempt: Number(d.attempt),
          at: millis(d.at),
          error: d.error,
        } as typeof live.raw.retry;
        const mapped = mapMessage(live.raw, id, live.context);
        const part = mapped.parts.find((p) => p.id === `${live.raw.id}:retry`);
        if (part) {
          this.#publish(id, {
            op: "part.upsert",
            messageID: live.raw.id,
            part,
          });
        }
      }
      this.changed(id);
      return;
    }
    if (
      /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)
    ) {
      this.#setLiveOpenTurn(this.#baselines.get(id), undefined);
      this.#clearRetry(id);
    }
    if (
      event.type.startsWith("session.") &&
      !event.type.startsWith("session.execution.")
    ) this.changed(id);
    if (/^session\.revert\./.test(event.type)) {
      const revert = event.type === "session.revert.staged"
        ? d.revert
        : undefined;
      await this.#revertObservations(
        id,
        event.type,
        text(record(revert).messageID),
        signal,
      );
      if (event.type === "session.revert.committed") {
        this.#confirmRevert(id, event);
      }
      await this.#revertEvent(
        id,
        revert,
        event.type === "session.revert.committed" && !this.#boundaries.has(id),
      );
      return;
    }
    if (event.type === "session.deleted") {
      await this.deleted(id);
      return;
    }
    if (event.type === "session.message.content.updated") {
      const target = text(d.messageID);
      if (target && !this.#reports) this.publication.replyRemoved(id, target);
      this.#repairHistory(id, target);
      return;
    }
    // Retain delivered future records even without a viewer; known native-only
    // metadata/control families remain outside transcript placement (plan 8.17).
    if (
      event.id && event.type.startsWith("session.") &&
      !knownSessionEvent(event.type)
    ) {
      const outcome = lifecycleRecord(event, id);
      await this.#observe(
        id,
        outcome.id,
        outcome,
        await this.requests.get(id, outcome.id),
        undefined,
        signal,
      );
      this.#repairHistory(id, text(d.messageID) ?? text(d.assistantMessageID));
      return;
    }
    const retained = typeof d.assistantMessageID === "string" &&
      this.#live.get(d.assistantMessageID)?.session === id;
    const subscribed = this.#subscriptions.has(id);
    const selectionChanged = event.type === "session.agent.selected" ||
      event.type === "session.model.selected";
    if (
      !subscribed && !selectionChanged &&
      !/^session\.(text|reasoning)\./.test(event.type) && !(retained &&
        /^session\.(text\.|reasoning\.|step\.(streamed|ended|failed)$)/.test(
          event.type,
        ))
    ) {
      if (
        event.type === "session.step.started" ||
        event.type === "session.step.ended" ||
        event.type === "session.step.failed" ||
        event.type === "session.inbox.delivered"
      ) {
        this.#recordMissedUnsubscribed(id);
      }
      if (
        typeof d.assistantMessageID === "string" &&
        /^session\.step\.(ended|failed)$/.test(event.type)
      ) {
        if (this.#reports) {
          this.#reports.transcript(id, {
            endedReplies: [d.assistantMessageID],
          });
        } else {
          this.#legacy?.publication.replyEnded(id, d.assistantMessageID);
        }
      }
      return;
    }
    if (subscribed) this.#bumpLiveEventEpoch(id);
    const sourceID = event.id?.replace(/^evt_/, "msg_");
    if (
      event.type === "session.inbox.enqueued" && typeof d.inboxID === "string"
    ) {
      const item = record(d.item);
      const created = event.created ?? Date.now();
      this.#queue(id, d.inboxID, item.type, item, created);
      this.#publish(id, {
        op: "message.upsert",
        message: inboxMessage(
          d.inboxID,
          item,
          created,
          id,
          this.#liveContext(id, d.inboxID, sequence),
        ),
      });
      return;
    }
    if (
      event.type === "session.synthetic" ||
      event.type === "session.instructions.updated" ||
      event.type === "session.skill.activated"
    ) {
      const raw = eventMessage(event);
      if (raw === null) return;
      if (raw === undefined) {
        this.#repairHistory(id);
        return;
      }
      const baseline = this.#baselines.get(id);
      if (baseline && isTurnAnchorMessage(raw)) {
        this.#settleSupersededOpenTurn(
          id,
          baseline,
          raw.id,
          millis(raw.time.created),
        );
        baseline.turnAnchor = raw.id;
        this.#setLiveOpenTurn(baseline, raw.id);
      }
      const baseContext = this.#liveContext(id, raw.id, sequence);
      const context = raw.type === "system"
        ? {
          ...baseContext,
          replyTo: this.#activeTurnReplyTo(id, event, assistant),
        }
        : baseContext;
      if (raw.type === "system") this.#context(baseline, raw.id, context);
      this.#publish(id, {
        op: "message.upsert",
        message: mapMessage(raw, id, context)!,
      });
      this.changed(id);
      return;
    }
    if (
      event.type === "session.shell.started" ||
      event.type === "session.shell.ended"
    ) {
      const shell = record(d.shell);
      if (typeof shell.id !== "string" || typeof shell.command !== "string") {
        this.#repairHistory(id);
        return;
      }
      const nativeID = this.#shellRecords.get(id)?.get(shell.id)?.messageID ??
        (event.type.endsWith("started") ? sourceID : undefined);
      if (!nativeID) {
        this.#findShell(id, shell.id, event);
        return;
      }
      this.#emitShell(
        id,
        nativeID,
        event,
        this.#liveContext(id, nativeID, sequence),
      );
      return;
    }
    if (event.type.startsWith("session.compaction.") && sourceID) {
      const known = this.#compactions.get(id),
        nativeID = this.#compactionID(id, event, sourceID)!;
      const status = event.type.endsWith("started")
        ? "running"
        : event.type.endsWith("failed")
        ? "failed"
        : "completed";
      if (event.type.endsWith("delta")) {
        if (known?.status === "running") {
          const raw = {
            ...known,
            summary: known.summary + (text(d.text) ?? ""),
          };
          this.#compactions.set(id, raw);
          // Live display only: start and end or failure are the durable writes.
          this.#publish(id, {
            op: "message.upsert",
            message: this.#map(
              raw,
              id,
              this.#liveContext(id, nativeID, sequence),
            )!,
          }, false);
        } else this.#repairHistory(id);
        return;
      }
      // Mirror the native message-updater's lifecycle shapes, including absent
      // metadata. A terminal record replaces streamed state; it cannot retain
      // fields the native terminal schema dropped or invent an empty object.
      const previous = known?.id === nativeID ? known : undefined;
      const raw = {
        id: nativeID,
        type: "compaction",
        status,
        reason: d.reason ?? "manual",
        ...(status === "failed" ? { error: d.error } : {
          summary: status === "running" ? "" : text(d.text) ?? "",
          ...(d.model ? { model: d.model } : {}),
          ...(d.native ? { native: d.native } : {}),
        }),
        ...(d.cost !== undefined ? { cost: d.cost } : {}),
        ...(d.tokens ? { tokens: d.tokens } : {}),
        metadata: status === "running"
          ? event.metadata
          : status === "failed"
          ? previous?.metadata ?? event.metadata
          : event.metadata
          ? { ...previous?.metadata, ...event.metadata }
          : previous?.metadata,
        time: previous?.time ?? { created: event.created ?? Date.now() },
      } as Extract<NativeMessage, { type: "compaction" }>;
      this.#compactions.set(id, structuredClone(raw));
      this.#setLiveOpenTurn(this.#baselines.get(id), undefined);
      const message = this.#map(
        raw,
        id,
        this.#liveContext(
          id,
          nativeID,
          sequence,
          status === "running" && known?.id !== nativeID,
        ),
      );
      if (message) this.#publish(id, { op: "message.upsert", message });
      this.changed(id);
      return;
    }
    if (selectionChanged) {
      const baseline = this.#baselines.get(id);
      const raw = subscribed ? eventMessage(event, baseline?.raw) : undefined;
      if (raw) {
        this.#publish(id, {
          op: "message.upsert",
          message: this.#map(
            raw,
            id,
            this.#liveContext(id, raw.id, sequence),
          )!,
        });
      }
      if (baseline) {
        this.#setLiveOpenTurn(baseline, undefined);
        // Update even offscreen. Replacing raw also fences an in-flight
        // presentation built before the native switch.
        replaceBaselineSession(
          baseline,
          event.type === "session.agent.selected"
            ? { ...baseline.raw, agent: d.agent as string }
            : { ...baseline.raw, model: d.model as NativeSession["model"] },
        );
      }
      const selection: AppliedSelection = {};
      if (
        event.type === "session.agent.selected" && typeof d.agent === "string"
      ) selection.agent = d.agent;
      if (event.type === "session.model.selected") {
        const model = record(d.model);
        if (
          typeof model.id === "string" && typeof model.providerID === "string"
        ) {
          selection.model = { provider: model.providerID, model: model.id };
          selection.variant = text(model.variant);
        }
      }
      if (baseline?.prompt) {
        baseline.prompt = mergePromptSelection(baseline.prompt, selection);
      }
      if (subscribed) {
        this.#publish(id, { op: "session.selection", selection });
        this.changed(id);
      }
      return;
    }
    if (event.type === "session.moved") {
      const baseline = this.#baselines.get(id);
      let raw = eventMessage(event, baseline?.raw);
      // The durable record owns `previous`: native derives it from its own
      // projection, which the session view does not reproduce exactly (an
      // empty subpath). The event-derived record stands in only while absent.
      if (raw) {
        try {
          raw = await this.reader.get(id, raw.id, this.#lifetime.signal);
        } catch (error) {
          this.#lifetime.signal.throwIfAborted();
          if (errorTag(error) !== "MessageNotFoundError") throw error;
        }
      }
      if (raw) {
        this.#publish(id, {
          op: "message.upsert",
          message: this.#map(
            raw,
            id,
            this.#liveContext(id, raw.id, sequence),
          )!,
        });
      }
      if (baseline) {
        this.#setLiveOpenTurn(baseline, undefined);
        baseline.raw.location = d.location as NativeSession["location"];
        baseline.raw.projectID = d.projectID as NativeSession["projectID"];
        baseline.raw.subpath = d.subpath as NativeSession["subpath"];
      }
      return;
    }
    if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    ) {
      const raw = eventMessage(event);
      if (raw) {
        const message = this.#map(
          raw,
          id,
          this.#liveContext(id, raw.id, sequence),
        );
        if (message) this.#publish(id, { op: "message.upsert", message });
      }
      if (!this.#reports) this.#legacyRecovery?.terminal(id);
      return;
    }
    const messageID = text(d.assistantMessageID);
    const finished = messageID
      ? this.#finished.get(id)?.get(messageID)
      : undefined;
    if (finished !== undefined) {
      const started = typeof d.started === "number" ? d.started : event.created;
      const clock = finished.at === undefined
        ? started
        : event.created ?? started;
      const boundary = finished.at ?? finished.start;
      if (
        event.type === "session.step.started" &&
        (boundary === undefined || clock !== undefined && clock > boundary)
      ) this.#finished.get(id)!.delete(messageID!);
      else return;
    }
    const currentAttempt = messageID ? this.#live.get(messageID) : undefined;
    if (
      currentAttempt && event.created !== undefined &&
      event.created < millis(currentAttempt.raw.time.created)
    ) return;
    if (event.type === "session.step.started" && messageID) {
      this.#missingLiveNotified.delete(`${id}\0${messageID}`);
      this.#rememberAnchor(id, messageID);
      const existing = this.#live.get(messageID);
      const restart = finished !== undefined;
      if (restart) this.#legacyRecovery?.restart(id, messageID);
      const model = record(d.model);
      if (
        typeof model.id !== "string" || typeof model.providerID !== "string" ||
        typeof d.agent !== "string"
      ) {
        this.#repairHistory(id, messageID);
        return;
      }
      this.#clearRetry(id, messageID);
      const raw: Extract<NativeMessage, { type: "assistant" }> = {
        id: messageID,
        type: "assistant",
        agent: d.agent,
        model: {
          id: model.id,
          providerID: model.providerID,
          ...(typeof model.variant === "string"
            ? { variant: model.variant }
            : {}),
        },
        metadata: event.metadata,
        ...(d.snapshot ? { snapshot: { start: d.snapshot as string } } : {}),
        content: existing?.raw.content ?? [],
        time: {
          created: typeof d.started === "number"
            ? d.started
            : event.created ?? Date.now(),
        },
      };
      const baseline = this.#baselines.get(id),
        context = {
          ...this.#assistantContext(
            id,
            messageID,
            existing?.context ?? baseline?.contexts.get(messageID) ?? {
              order: nextLiveSourceOrder(
                baseline,
                sequence,
                () => ++this.#revisions,
              ),
            },
            text(d.parentID) ??
              text(
                record("metadata" in event ? event.metadata : undefined)
                  .parentID,
              ),
            true,
          ),
          terminal: undefined,
        };
      this.#context(baseline, messageID, context);
      this.#setLiveOpenTurn(baseline, context.replyTo ?? messageID);
      const endedParts = existing?.endedParts ?? new Set<string>();
      this.#live.set(messageID, { session: id, raw, context, endedParts });
      if (this.#reports) {
        this.#reports.activity(id, {
          state: "busy",
          reply: messageID,
          at: raw.time.created,
          attempt: Number.isSafeInteger(d.attempt)
            ? Number(d.attempt)
            : undefined,
        });
      } else this.publication.replyOpened(id, messageID);
      const message = mapMessage(
        raw,
        id,
        context,
        this.#reports
          ? undefined
          : (part, text, ended) =>
            this.publication.observePart(
              id,
              messageID,
              part,
              () => ({ text }),
              ended || endedParts.has(part.id),
            ),
      );
      this.#publish(id, {
        op: "message.upsert",
        message: restart ? { ...message, parts: [] } : message,
        ...(restart ? { restart: true } : {}),
      });
      if (baseline && message.role === "assistant") {
        baseline.lastTurnAssistant = {
          turnID: context.replyTo ?? messageID,
          message: { ...message, parts: [] },
        };
      }
      this.#questionEdge(id, context.replyTo);
      this.changed(id);
      return;
    }
    if (messageID) {
      const live = this.#live.get(messageID);
      if (event.type === "session.step.streamed") {
        if (live && event.created !== undefined) {
          // This is the native persisted output edge. The later terminal event
          // includes bookkeeping/tool settlement and must not replace that clock.
          live.raw.time.streamed = event.created;
          const header = mapMessage(live.raw, id, live.context)!;
          header.parts = [];
          this.#publish(id, { op: "message.upsert", message: header });
          return;
        }
        if (
          !live && this.#reports &&
          classifyMissingLiveEvent({
              subscribed,
              hasLive: false,
              eventType: event.type,
            }) === "request-message"
        ) {
          this.#requestMissingMessage(id, messageID);
          return;
        }
      }
      if (/^session\.(text|reasoning)\./.test(event.type)) {
        // Native deltas are not persisted until block end. The existing stream
        // owner retains unfinished source before its first viewer, without reads
        // or publication; a later native page overlays that same authority.
        const acquired = this.#subscriptions.has(id) || !!live;
        const kind = event.type.includes(".reasoning.") ? "reasoning" : "text",
          ordinal = d.ordinal;
        if (!Number.isSafeInteger(ordinal) || Number(ordinal) < 0) return;
        const pid = partID(messageID, kind, Number(ordinal));
        const previous = this.#reports
          ? undefined
          : this.publication.part(id, messageID, pid);
        const priorNative = live?.raw.content.filter((p) =>
          p.type === kind
        )[Number(ordinal)];
        const shell: FixtureTextIdentity = kind === "text"
          ? { kind: "text", id: pid, synthetic: false }
          : {
            kind: "reasoning" as const,
            id: pid,
            time: {
              start: previous?.kind === "reasoning"
                ? previous.time.start
                : priorNative?.type === "reasoning" &&
                    priorNative.time?.created !== undefined
                ? millis(priorNative.time.created)
                : event.type.endsWith(".started")
                ? (event.created ?? Date.now())
                : (millis(live?.raw.time.created) || event.created ||
                  Date.now()),
              ...(event.type.endsWith(".ended")
                ? { end: event.created ?? Date.now() }
                : {}),
            },
          };
        if (event.type.endsWith(".delta")) {
          if (this.#reports) {
            if (
              typeof d.delta === "string" &&
              (acquired || this.#reports.text(id, pid) !== undefined)
            ) {
              this.#reports.appendText(id, messageID, pid, d.delta);
            }
            if (
              !live &&
              classifyMissingLiveEvent({
                  subscribed,
                  hasLive: false,
                  eventType: event.type,
                }) === "request-message"
            ) {
              this.#requestMissingMessage(id, messageID);
            }
            return;
          }
          if (
            typeof d.delta === "string" &&
            !this.publication.append(
              id,
              messageID,
              pid,
              d.delta,
            )
          ) {
            if (acquired) this.recovery.touch(id, messageID, pid);
          }
          return;
        }
        if (event.type.endsWith(".started")) {
          // A native page can expose the empty block before its start event is
          // dispatched. Only an event-owned append source consumes that start;
          // an HTTP checkpoint is replacement authority, never an append seed.
          if (previous?.stream?.mode === "appendable") return;
          if (
            !live?.raw.content.filter((p) => p.type === kind)[Number(ordinal)]
          ) {
            live?.raw.content.push(
              kind === "text" ? { type: "text", text: "" } : {
                type: "reasoning",
                text: "",
                ...(d.native === undefined ? {} : {
                  native: record(d.native) as NonNullable<
                    NativeMessage["metadata"]
                  >,
                }),
                time: { created: event.created ?? Date.now() },
              },
            );
          }
          if (this.#reports) {
            this.#reports.startText(
              id,
              messageID,
              nativePartFact(shell, messageID),
            );
            if (
              !live &&
              classifyMissingLiveEvent({
                  subscribed,
                  hasLive: false,
                  eventType: event.type,
                }) === "request-message"
            ) {
              this.#requestMissingMessage(id, messageID);
            }
            return;
          }
          const part = this.publication.open(id, messageID, shell, "");
          if (acquired) {
            this.#publish(id, {
              op: "part.upsert",
              messageID,
              part,
            });
            this.recovery.part(messageID, pid, id);
          }
          return;
        }
        if (event.type.endsWith(".ended") && typeof d.text === "string") {
          if (
            !acquired && !previous && this.#reports?.text(id, pid) === undefined
          ) return;
          const nativePart = live?.raw.content.filter((p) =>
            p.type === kind
          )[Number(ordinal)];
          if (nativePart?.type === "text" || nativePart?.type === "reasoning") {
            nativePart.text = d.text;
            if (d.native !== undefined) {
              nativePart.native = record(d.native) as NonNullable<
                NativeMessage["metadata"]
              >;
            }
            if (nativePart.type === "reasoning") {
              nativePart.time = {
                created: nativePart.time?.created ??
                  (shell.kind === "reasoning"
                    ? shell.time.start
                    : event.created ?? Date.now()),
                completed: event.created ?? Date.now(),
              };
            }
          }
          shell.source = nativeSource(
            kind,
            nativePart ??
              {
                type: kind,
                text: d.text,
                ...(d.native === undefined ? {} : { native: d.native }),
              },
            d.text,
          );
          if (this.#reports) {
            this.#reports.endText(
              id,
              messageID,
              nativePartFact(shell, messageID),
              d.text,
            );
            live?.endedParts.add(pid);
            if (
              !live &&
              classifyMissingLiveEvent({
                  subscribed,
                  hasLive: false,
                  eventType: event.type,
                }) === "request-message"
            ) {
              this.#requestMissingMessage(id, messageID);
            }
            return;
          }
          const finished = this.publication.partEnded(
            id,
            messageID,
            shell,
            d.text,
          );
          live?.endedParts.add(pid);
          this.#publish(id, {
            op: "part.upsert",
            messageID,
            part: finished,
            lastOutput: event.created,
          });
          if (acquired) this.recovery.part(messageID, pid, id);
          return;
        }
      }
      if (
        event.type === "session.step.ended" ||
        event.type === "session.step.failed"
      ) {
        this.#missingLiveNotified.delete(`${id}\0${messageID}`);
        this.#rememberAnchor(id, messageID);
        this.#clearRetry(id, messageID);
        if (!live) {
          let finished = this.#finished.get(id);
          if (!finished) this.#finished.set(id, finished = new Map());
          finished.set(
            messageID,
            event.created === undefined ? {} : { at: event.created },
          );
          if (this.#reports) {
            this.#reports.activity(id, {
              state: "ended",
              reply: messageID,
              at: event.created,
            });
            return;
          }
          this.#repairPoint(id, messageID, `${messageID}:finish`);
          this.#legacyRecovery?.terminal(id, messageID);
          return;
        }
        const raw = {
          ...live.raw,
          ...(d.cost !== undefined ? { cost: d.cost } : {}),
          ...(d.tokens !== undefined ? { tokens: d.tokens } : {}),
          ...(d.error ? { error: d.error } : {}),
          finish: d.finish ??
            (event.type.endsWith("failed") ? "error" : undefined),
          rawFinish: d.rawFinish,
          native: d.native,
          ...(d.snapshot || d.files
            ? {
              snapshot: {
                ...live.raw.snapshot,
                ...(d.snapshot ? { end: d.snapshot } : {}),
                ...(d.files ? { files: d.files } : {}),
              },
            }
            : {}),
          time: {
            ...live.raw.time,
            ...(event.created === undefined
              ? {}
              : { completed: event.created }),
          },
        } as typeof live.raw;
        if (this.#reports) {
          this.#reports.activity(id, {
            state: "ended",
            reply: messageID,
            at: event.created,
          });
        } else this.publication.replyEnded(id, messageID);
        const header = mapMessage(raw, id, live.context)!;
        if (header.role === "assistant" && event.created === undefined) {
          header.terminal = true;
        }
        const boundaries = header.parts.filter((p) =>
          p.kind === "external" && p.name === interruptionRecord
        );
        header.parts = [];
        this.#publish(id, { op: "message.upsert", message: header });
        const baseline = this.#baselines.get(id);
        const stepTurnID = live.context.replyTo ?? messageID;
        if (
          baseline && header.role === "assistant" &&
          baseline.openTurn === stepTurnID
        ) {
          baseline.lastTurnAssistant = {
            turnID: stepTurnID,
            message: header,
          };
        }
        for (const part of boundaries) {
          this.#publish(id, { op: "part.upsert", messageID, part });
        }
        this.#publish(id, {
          op: "part.upsert",
          messageID,
          part: {
            kind: "step",
            id: `${messageID}:finish`,
            phase: "finish",
            source: nativeSource("assistant", raw),
            ...(typeof d.cost === "number" ? { cost: d.cost } : {}),
            ...(completeTokens(d.tokens)
              ? { tokens: completeTokens(d.tokens) }
              : {}),
          },
        });
        if (!this.#reports) this.#legacyRecovery?.terminal(id, messageID);
        this.#live.delete(messageID);
        let finished = this.#finished.get(id);
        if (!finished) this.#finished.set(id, finished = new Map());
        finished.set(messageID, {
          start: millis(live.raw.time.created),
          ...(event.created === undefined ? {} : { at: event.created }),
        });
        this.#questionEdge(id, live.context.replyTo);
        this.changed(id);
        return;
      }
      if (/^session\.tool\./.test(event.type)) {
        if (!live) {
          this.#repairPoint(
            id,
            messageID,
            partID(messageID, "tool", text(d.id) ?? ""),
          );
          return;
        }
        await this.#tool(event, live);
        return;
      }
    }
    // Non-step projected messages are checkpointed once at their durable edge.
    if (event.type === "session.inbox.delivered") {
      this.changed(id);
      const nativeID = text(d.inboxID);
      const kind = nativeID
        ? this.#queued.get(id)?.get(nativeID)?.kind
        : undefined;
      if (nativeID) this.#queued.get(id)?.delete(nativeID);
      // Native materializes a message under the inbox ID only for prompt
      // items. A compaction start reuses the ID as its input; a move's record
      // comes from its own session.moved event, so its queued item retires.
      if (!nativeID || kind === "compaction") return;
      if (kind === "move") {
        this.#publish(id, { op: "message.remove", messageID: nativeID });
        return;
      }
      // Join the native generation as well: its dispatcher drains this event
      // before it can notify us of a disconnect.
      return await this.#own(this.#withBoundary(
        id,
        this.#client?.signal,
        (signal) => this.#delivered(id, nativeID, signal),
      ));
    }
    // Known control-only observations have no chronological message. Any other
    // change that did not map above must consult native history, not disappear.
    if (
      event.type.startsWith("session.") && !new Set([
        "session.created",
        "session.forked",
        "session.renamed",
        "session.metadata.updated",
        "session.archived",
        "session.unarchived",
        "session.viewed",
        "session.permissions",
        "session.usage.recorded",
        "session.usage.updated",
        "session.execution.started",
      ]).has(event.type)
    ) this.#repairHistory(id, text(d.messageID) ?? text(d.assistantMessageID));
  }
  #liveContext(
    id: string,
    messageID: string,
    sequence: number | undefined,
    admitted = false,
  ): MessageContext {
    const baseline = this.#baselines.get(id);
    const existing = baseline?.contexts.get(messageID);
    if (existing && !admitted) return existing;
    const context = {
      order: nextLiveSourceOrder(baseline, sequence, () => ++this.#revisions),
      replyTo: baseline?.turnAnchor ?? baseline?.prompt?.id,
    };
    this.#context(baseline, messageID, context);
    return context;
  }
  async #refreshInboxItem(
    id: string,
    nativeID: string,
    signal: AbortSignal,
    sequence: number | undefined,
  ): Promise<void> {
    const inbox = await this.reader.inbox(id, signal);
    signal.throwIfAborted();
    if (inbox.state !== "available" || !this.#subscriptions.has(id)) return;
    const row = inbox.items.find((item) => item.id === nativeID);
    if (!row) return;
    const item = row as unknown as Record<string, unknown>;
    const created = millis(row.time.created);
    this.#queue(id, row.id, row.type, item, created);
    this.#publish(id, {
      op: "message.upsert",
      message: inboxMessage(
        row.id,
        item,
        created,
        id,
        this.#liveContext(id, row.id, sequence),
      ),
    });
  }
  async #delivered(
    id: string,
    nativeID: string,
    signal: AbortSignal,
  ): Promise<void> {
    let raw: NativeMessage;
    try {
      raw = await this.reader.get(id, nativeID, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Absence proves only that delivery made no native message.
      if (errorTag(error) !== "MessageNotFoundError") throw error;
      this.#publish(id, { op: "message.remove", messageID: nativeID });
      return;
    }
    const baseline = await this.#baseline(id, signal);
    signal.throwIfAborted();
    const openTurnRevision = baseline.openTurnRevision ?? 0;
    const facts = await this.#facts({
      sessionID: id,
      messages: [raw.id],
      cutoff: baseline.raw.revert?.messageID,
    }, signal);
    signal.throwIfAborted();
    const context = facts.contexts[raw.id];
    if (context) {
      if (isTurnAnchorMessage(raw)) {
        this.#settleSupersededOpenTurn(
          id,
          baseline,
          raw.id,
          millis(raw.time.created),
        );
      }
      this.#acceptFacts(baseline, facts, openTurnRevision);
      const message = await this.#mapWithHelperEdges(raw, id, context, signal);
      if (message) {
        this.#rememberAnchor(id, raw.id);
        this.#publish(id, { op: "message.upsert", message });
      }
    }
  }
  #clearRetry(session: string, messageID?: string): void {
    for (const live of this.#live.values()) {
      if (
        live.session !== session || !live.raw.retry ||
        messageID !== undefined && live.raw.id !== messageID
      ) continue;
      delete live.raw.retry;
      this.#publish(session, {
        op: "part.remove",
        messageID: live.raw.id,
        partID: `${live.raw.id}:retry`,
      });
    }
  }
  #queue(
    session: string,
    inboxID: string,
    kind: unknown,
    item?: Record<string, unknown>,
    created?: number,
  ): void {
    if (typeof kind !== "string") return;
    let known = this.#queued.get(session);
    if (!known) this.#queued.set(session, known = new Map());
    known.set(inboxID, {
      kind,
      ...(item ? { item } : {}),
      ...(created !== undefined ? { created } : {}),
    });
  }
  #acquireShell(
    id: string,
    raw: ShellMessage,
    context: MessageContext,
  ): ShellMessage {
    let records = this.#shellRecords.get(id);
    if (!records) this.#shellRecords.set(id, records = new Map());
    if (raw.status === "running") {
      // A read can cross the end event carrying an older native row. Never
      // publish that row or use it to restart the output watcher.
      const settled = records.get(raw.shellID)?.settled;
      if (settled) return settled;
      records.set(raw.shellID, { messageID: raw.id });
      this.#watchShell(id, raw, context);
    } else {
      records.set(raw.shellID, { messageID: raw.id, settled: raw });
      const watcher = this.#shells.get(raw.shellID);
      this.#shells.delete(raw.shellID);
      watcher?.controller.abort();
    }
    return raw;
  }
  #watchShell(
    id: string,
    raw: ShellMessage,
    context: MessageContext,
  ): void {
    if (this.#shells.has(raw.shellID) || !this.#subscriptions.has(id)) return;
    const baseline = this.#baselines.get(id);
    if (!baseline) return;
    const controller = new AbortController(),
      signal = AbortSignal.any([
        controller.signal,
        baseline.controller.signal,
        this.#lifetime.signal,
      ]);
    const shell: LiveShell = {
      session: id,
      raw: structuredClone(raw),
      context,
      location: { directory: baseline.raw.location.directory },
      controller,
      task: Promise.resolve(),
    };
    this.#shells.set(raw.shellID, shell);
    shell.task = this.#own(
      (async () => {
        let cursor = 0, output = "";
        while (!signal.aborted && this.#shells.get(raw.shellID) === shell) {
          const page = await this.reader.client().read(
            (api) =>
              api.shell.output({
                id: raw.shellID,
                location: shell.location,
                cursor,
                limit: Math.min(65536, Math.max(0, 1024 * 1024 - cursor)),
              }, { signal }),
            signal,
            "interactive",
          );
          signal.throwIfAborted();
          if (this.#shells.get(raw.shellID) !== shell) {
            return;
          }
          output += page.data.output;
          cursor = page.data.cursor;
          shell.raw.output = {
            output,
            cursor,
            size: page.data.size,
            truncated: page.data.truncated || page.data.size > cursor,
          };
          const mapped = mapMessage(shell.raw, id, context);
          if (mapped) {
            this.#publish(id, { op: "message.upsert", message: mapped });
          }
          if (cursor >= 1024 * 1024) break;
          if (cursor >= page.data.size) {
            await new Promise<void>((resolve, reject) => {
              const done = () => {
                  clearTimeout(timer);
                  signal.removeEventListener("abort", abort);
                  resolve();
                },
                abort = () => {
                  clearTimeout(timer);
                  signal.removeEventListener("abort", abort);
                  reject(signal.reason);
                },
                timer = setTimeout(done, this.options.policy.retryms);
              signal.addEventListener("abort", abort, { once: true });
              if (signal.aborted) abort();
            });
          }
        }
      })().catch((error) => {
        if (!signal.aborted) this.options.diagnostic(error);
      }).finally(() => {
        if (this.#shells.get(raw.shellID) === shell) {
          this.#shells.delete(raw.shellID);
        }
      }),
    );
  }
  async #tool(
    event: V2Event,
    live: {
      session: string;
      raw: Extract<NativeMessage, { type: "assistant" }>;
      context: MessageContext;
    },
  ): Promise<void> {
    const d = event.data, callID = text(d.id);
    if (!callID) return;
    let tool = live.raw.content.find((p) =>
      p.type === "tool" && p.id === callID
    ) as Extract<typeof live.raw.content[number], { type: "tool" }> | undefined;
    if (
      tool &&
      (tool.state.status === "completed" || tool.state.status === "error") &&
      event.type !== "session.tool.success" &&
      event.type !== "session.tool.failed"
    ) return;
    if (tool && event.type === "session.tool.input.started") return;
    if (
      tool && event.type.startsWith("session.tool.input.") &&
      tool.state.status !== "streaming"
    ) return;
    if (
      tool && event.type === "session.tool.called" &&
      tool.state.status !== "streaming"
    ) return;
    if (event.type === "session.tool.input.started") {
      tool = {
        type: "tool",
        id: callID,
        name: text(d.name) ?? "",
        state: { status: "streaming", input: "" },
        time: { created: event.created ?? Date.now() },
      };
      live.raw.content.push(tool);
    }
    if (!tool) {
      this.#repairPoint(
        live.session,
        live.raw.id,
        partID(live.raw.id, "tool", callID),
      );
      return;
    }
    if (
      (tool.state.status === "completed" || tool.state.status === "error") &&
      event.type !== "session.tool.success" &&
      event.type !== "session.tool.failed"
    ) return;
    if (
      event.type === "session.tool.input.delta" &&
      tool.state.status === "streaming"
    ) {
      tool.state = {
        status: "streaming",
        input: tool.state.input + (text(d.delta) ?? ""),
      };
    }
    if (event.type === "session.tool.input.ended") {
      tool.state = { status: "streaming", input: text(d.text) ?? "" };
    }
    if (event.type === "session.tool.called") {
      tool.executed = typeof d.executed === "boolean" ? d.executed : undefined;
      tool.native = d.native === undefined
        ? undefined
        : record(d.native) as NonNullable<NativeMessage["metadata"]>;
      tool.state = {
        status: "running",
        input: record(d.input),
        metadata: {},
      } as Extract<typeof tool.state, { status: "running" }>;
      tool.time.ran = event.created ?? Date.now();
    }
    if (
      event.type === "session.tool.progress" && tool.state.status === "running"
    ) {
      tool.state = {
        ...tool.state,
        metadata: record(d.metadata),
      } as typeof tool.state;
    }
    if (
      event.type === "session.tool.success" ||
      event.type === "session.tool.failed"
    ) {
      tool.executed = d.executed === true || tool.executed === true;
      if (d.native !== undefined) {
        tool.native = {
          ...tool.native,
          ...record(d.native) as NonNullable<NativeMessage["metadata"]>,
        };
      }
      const input = parseJsonRecord(tool.state.input, { partial: true });
      tool.state = {
        status: event.type.endsWith("success") ? "completed" : "error",
        input,
        ...(d.content ? { content: d.content } : {}),
        metadata: d.metadata,
        ...(d.error ? { error: d.error } : {}),
      } as typeof tool.state;
      tool.time.completed = event.created ?? Date.now();
    }
    const value = mapTool(tool, live.raw.id);
    const lookup = value.tool === "task" && value.status === "running" &&
        !value.childSessionID
      ? this.helperEdges.child(live.session, live.raw.id, value.callID)
      : undefined;
    const child = lookup && await lookup;
    if (lookup && this.#live.get(live.raw.id) !== live) return;
    const part = this.#helperPart(live.session, live.raw.id, {
      kind: "tool",
      id: partID(live.raw.id, "tool", callID),
      call: value,
      source: nativeSource("tool", tool),
    }, child ? new Map([[value.callID, child]]) : undefined);
    this.#pruneHelpers();
    if (part) {
      this.#publish(live.session, {
        op: "part.upsert",
        messageID: live.raw.id,
        part,
        lastOutput: event.created,
      });
    }
    if (
      tool.name === "question" && (event.type === "session.tool.called" ||
        event.type === "session.tool.success" ||
        event.type === "session.tool.failed")
    ) {
      this.#questionEdge(live.session, live.context.replyTo, true);
    }
    this.changed(live.session);
  }
  #repairPoint(session: string, message: string, part: string): void {
    if (this.#reports) {
      this.#reports.transcript(session, { repair: [{ message, part }] });
    } else this.#legacyRecovery?.touch(session, message, part);
  }
  async stop(): Promise<void> {
    this.#archiveBoundaries.clear();
    this.#legacy?.publication.ownerLost();
    this.#checking = false;
    this.#lifetime.abort();
    await this.colors?.stop();
    this.#revertCommits.clear();
    this.#watermarks.clear();
    this.#anchors.clear();
    this.#client = undefined;
    const owned = [...this.#tasks];
    const prefetch = [...this.#prefetch.values()].map((w) => w.promise);
    const shells = [...this.#shells.values()].map((w) => w.task);
    this.release();
    this.#subscriptions.clear();
    this.#legacy?.publication.stop();
    await this.#legacyRecovery?.stop();
    await Promise.all(prefetch);
    await Promise.all(shells);
    await Promise.allSettled(owned);
    await Promise.all([this.requests.close(), this.helperEdges.close()]);
  }
  #releaseHelpers(parent?: string): void {
    for (const [key, link] of this.#helperLinks) {
      if (parent === undefined || link.parent === parent) {
        this.#helperLinks.delete(key);
      }
    }
    this.#pruneHelpers();
  }
  #pruneHelpers(): void {
    for (const child of this.#helperHints) {
      if (![...this.#helperLinks.values()].some((l) => l.child === child)) {
        this.#helperHints.delete(child);
      }
    }
    for (const [child, work] of this.#helperReads) {
      if (![...this.#helperLinks.values()].some((l) => l.child === child)) {
        this.#helperReads.delete(child);
        work.controller.abort();
      }
    }
    for (const child of this.#helperProgress.keys()) {
      if (![...this.#helperLinks.values()].some((l) => l.child === child)) {
        this.#helperProgress.delete(child);
      }
    }
  }
  #decorateHelpers(
    message: Message,
    children?: ReadonlyMap<string, string>,
  ): Message {
    for (const [key, link] of this.#helperLinks) {
      if (link.parent === message.sessionID && link.message === message.id) {
        this.#helperLinks.delete(key);
      }
    }
    const parts = message.parts.map((part) =>
      this.#helperPart(message.sessionID, message.id, part, children)
    );
    this.#pruneHelpers();
    return { ...message, parts };
  }
  #helperPart(
    parent: string,
    message: string,
    part: NativePart,
    children?: ReadonlyMap<string, string>,
  ): NativePart {
    part = this.#linkHelperEdge(part, children);
    if (this.#reports) return part;
    const key = JSON.stringify([parent, message, part.id]);
    this.#helperLinks.delete(key);
    if (part.kind !== "tool" || part.call.tool !== "task") return part;
    const child = part.call.childSessionID;
    if (!child) return part;
    const progress = this.#helperSummary(child);
    if (this.#subscriptions.has(parent)) {
      this.#helperLinks.set(key, {
        parent,
        message,
        part: part.id,
        child,
        revision: progress.revision,
      });
      this.#requestHelper(child);
    }
    if (!this.#helperHints.has(child) && this.#legacy?.requestHelper) {
      this.#helperHints.add(child);
      this.#legacy.requestHelper(child);
    }
    return { ...part, call: { ...part.call, childSessionID: child, progress } };
  }
  #linkHelperEdge(
    part: NativePart,
    children?: ReadonlyMap<string, string>,
  ): NativePart {
    if (part.kind !== "tool" || part.call.tool !== "task") return part;
    if (part.call.childSessionID) {
      this.#helperChildren.add(part.call.childSessionID);
      return part;
    }
    const childSessionID = part.call.status === "running"
      ? children?.get(part.call.callID)
      : undefined;
    if (childSessionID) {
      this.#helperChildren.add(childSessionID);
      return { ...part, call: { ...part.call, childSessionID } };
    }
    return part;
  }
  #helperSummary(child: string): HelperSummary {
    return this.#helperProgress.get(child) ?? this.#legacy?.helper?.(child) ?? {
      state: "digesting",
      revision: 0,
      progress: { state: "pending" },
    };
  }
  helper(child: string, summary: HelperSummary): void {
    // Scalar index changes invalidate only an existing viewer-owned read.
    // They never acquire helper bodies for idle/background aggregation.
    if (summary) this.#requestHelper(child, true);
  }
  #requestHelper(child: string, refresh = false): void {
    if (
      ![...this.#helperLinks.values()].some((link) =>
        link.child === child && this.#subscriptions.has(link.parent)
      )
    ) return;
    const active = this.#helperReads.get(child);
    if (active) {
      if (refresh) active.dirty = true;
      return;
    }
    if (!refresh && this.#helperProgress.has(child)) return;
    const work = { controller: new AbortController(), dirty: false };
    this.#helperReads.set(child, work);
    const signal = AbortSignal.any([
      work.controller.signal,
      this.#lifetime.signal,
    ]);
    this.#own(
      (async () => {
        do {
          work.dirty = false;
          const summary = await new TranscriptReads(
            this.reader,
            () => undefined,
          )
            .helperProgress(child, signal);
          signal.throwIfAborted();
          if (this.#helperReads.get(child) !== work) return;
          if (work.dirty) continue;
          const previous = this.#helperSummary(child);
          const revision = Math.max(
            this.#helperProgress.get(child)?.revision ?? 0,
            ...[...this.#helperLinks.values()].filter((l) => l.child === child)
              .map((l) => l.revision),
          ) + 1;
          const value = {
            ...summary,
            revision,
            progress: summary.progress.state === "known"
              ? knownDerived(
                summary.progress.value,
                summary.progress.witness.source,
                revision,
                summary.progress.final,
                previous.progress,
              )
              : previous.progress.state === "known"
              ? previous.progress
              : summary.progress,
          };
          const same = value.state === previous.state &&
            (value.progress === previous.progress ||
              value.progress.state !== "known" &&
                value.progress.state === previous.progress.state);
          // Reader completion is not a progress change. Cache the result so
          // passive decoration stays quiet without advancing the client clock.
          if (same) value.revision = previous.revision;
          this.#helperProgress.set(child, value);
          if (!same) this.#publishHelper(child, value);
        } while (work.dirty);
      })().catch((error) => {
        if (!signal.aborted) {
          this.options.diagnostic(error);
          const previous = this.#helperSummary(child);
          if (
            previous.progress.state === "known" &&
            previous.state !== "unavailable"
          ) {
            const summary = {
              ...previous,
              state: "unavailable" as const,
              revision: previous.revision + 1,
            };
            this.#helperProgress.set(child, summary);
            this.#publishHelper(child, summary);
          }
        }
      }).finally(() => {
        if (this.#helperReads.get(child) === work) {
          this.#helperReads.delete(child);
          if (work.dirty && !signal.aborted) this.#requestHelper(child, true);
        }
      }),
    );
  }
  #publishHelper(
    child: string,
    summary: HelperSummary,
  ): void {
    for (const link of this.#helperLinks.values()) {
      if (
        link.child !== child || summary.revision <= link.revision ||
        !this.#subscriptions.has(link.parent)
      ) continue;
      link.revision = summary.revision;
      this.#publish(link.parent, {
        op: "task.progress",
        messageID: link.message,
        partID: link.part,
        childSessionID: child,
        summary,
      });
    }
  }
}
/** An exact archive read covers the requested records, not a paginated turn. */
function snapshotRanges(items: readonly Message[]): ReplyRangeFact[] {
  const ids = new Set(items.map(function exactTurn(message) {
    return message.role === "assistant"
      ? message.replyTo ?? message.id
      : message.id;
  }));
  return [...ids].map(function range(turnID) {
    return { turnID, complete: true };
  });
}

function legacyTurnRanges(
  ranges: readonly ReplyRangeFact[],
): MessagePage["turns"] {
  return Object.fromEntries(ranges.map(function range(boundary) {
    return [boundary.turnID, { boundary }];
  }));
}

/** Full operations only. Delta blocks require their seeded event stream. */
function overlay(items: Message[], op: ContentOp): Message[] {
  if (op.op === "message.remove") {
    return items.filter((m) => m.id !== op.messageID);
  }
  if (op.op === "message.upsert") {
    const old = items.find((m) => m.id === op.message.id);
    if (
      old?.role === "assistant" && isAssistantTerminal(old) &&
      op.message.role === "assistant" &&
      !isAssistantTerminal(op.message) && !op.restart
    ) return items;
    return [...items.filter((m) => m.id !== op.message.id), {
      ...op.message,
      parts: op.message.parts.length ? op.message.parts : old?.parts ?? [],
    }].sort(compareMessages);
  }
  if (op.op !== "part.upsert" && op.op !== "part.remove") return items;
  return items.map((m) => {
    if (m.id !== op.messageID) return m;
    const partID = op.op === "part.upsert" ? op.part.id : op.partID;
    const parts = [...m.parts], index = parts.findIndex((p) => p.id === partID);
    if (op.op === "part.remove") {
      return {
        ...m,
        parts: parts.filter((p) => p.id !== partID),
      };
    }
    if (index < 0) parts.push(op.part);
    else parts[index] = op.part;
    return { ...m, parts };
  });
}
