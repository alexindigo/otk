// SPDX-License-Identifier: LGPL-3.0-only
import { entityKey, randomID, sessionMissingReason } from "@otk/protocol";
import { type EntityStateStore, sessionRunning } from "./entity-state.ts";
import {
  type ClockedContent,
  compareOwnedTranscriptVersion,
  compareTranscriptVersion,
  type ContentClock,
  ContentDeliveryDiagnostics,
  type HeldMessageWindow,
  isTranscriptSuperseded,
  type LatestPrompt,
  type LoadCoverage,
  MESSAGE_PAGE_SIZE,
  MESSAGE_WINDOW_SIZE,
  type MessageBodyDigest,
  type MessageCursor,
  type MessagePage,
  type MessagePolicy,
  restoreKnownBodies,
  supersededTranscript,
  type TranscriptDelta,
  transcriptInvalidationOwner,
  type TranscriptOwnerKey,
  type TranscriptPosition,
  type TranscriptReadOutcome,
  type TranscriptReadWitness,
  type TranscriptSuperseded,
  type TranscriptVersion,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import { RequestFailure, retireFailureOccurrence } from "./failures.ts";
import { isSessionMissing, type SessionVerdicts } from "./session-verdicts.ts";
import {
  canPrepareReplyCopySource,
  createReplyCopySource,
  snapshotPageRequestOptions,
} from "./reply-copy-source.ts";
import { createProgress, type ProgressDisplay } from "./progress.ts";
import {
  type FailureValue,
  failureValue,
  feedbackError,
  operationFailure,
} from "./failure-features.ts";
import type { ContentOp, ContentSession, Message, Part } from "@otk/protocol";
import {
  isAssistantTerminal,
  isAttentionOp,
  isCancellation,
} from "@otk/protocol";
import {
  createNativeSources,
  type NativeSourceOwner,
} from "./native-sources.ts";
import { createToolDetails, type ToolDetailOwner } from "./tool-details.ts";
import {
  compareMessages,
  isRealPrompt,
  mergePromptSelection,
} from "@otk/protocol";
import { belongsToSession } from "@otk/protocol";
import type { IndexEntry } from "@otk/protocol";
import type { ServerFrame } from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import {
  contentMetadata,
  type ContentState,
  emptyContent,
  reduce,
  reduceRecovery,
} from "./reduce.ts";
import type { Selection } from "./session.ts";
import type {
  BodyTarget,
  Temperature,
  TranscriptRange,
} from "./transcripts.ts";
import { MESSAGE_ADMISSION_WATERMARK } from "./message-policy.ts";
import {
  type AcquiredWindow,
  type CoverageGap,
  createAcquiredRange,
  listsQueue,
} from "./acquired-range.ts";
import {
  createTranscriptInteraction,
  type TranscriptInteraction,
} from "./transcript-interaction.ts";
import type { Disclosures } from "./disclosure.ts";
import { sessionKey } from "./index.ts";
import {
  createTranscriptProjection,
  type TranscriptInsertion,
  type TranscriptProjection,
  type TranscriptReply,
} from "./transcript-projection.ts";
import type {
  CachedTranscript,
  CachedTranscriptFacts,
  LocalCache,
} from "./local-cache.ts";
import {
  browserEnvironment,
  type ClientEnvironment,
  type EnvironmentTimer,
} from "./environment.ts";
import {
  advanceContiguousClock,
  continuesFrom,
  createBodyWitness,
  savedBaselinePage,
  transcriptFacts,
} from "./transcript-snapshot.ts";

function promptAfter(
  previous: LatestPrompt | undefined,
  message: Message,
  read: (id: string) => Message | undefined,
): LatestPrompt | undefined {
  if (!isRealPrompt(message)) {
    return previous?.id === message.id ? undefined : previous;
  }
  const known = previous && read(previous.id);
  if (
    known && known.id !== message.id &&
    compareMessages(known, message) > 0
  ) return previous;
  return {
    id: message.id,
    agent: message.agent,
    model: message.model,
    variant: message.variant,
  };
}

export interface TranscriptGapState extends CoverageGap {
  state: "idle" | "loading" | "failed";
  failure?: FailureValue;
  retry?(): Promise<void>;
}

/** A saved transcript as shown before the server has confirmed it. */
export type TranscriptPreview =
  & Pick<CachedTranscript, "items">
  & CachedTranscriptFacts;

export type TranscriptPresence = "unknown" | "empty" | "messages";
export type TranscriptSyncState = "idle" | "cached" | "live";

/** Whether ensure() must join the in-flight or required newest-read lifetime
 * instead of walking older() cursors (e.g. while holding a clockless preview). */
export function shouldJoinNewestRead(input: {
  loading: boolean;
  missing: boolean;
  syncState: TranscriptSyncState;
  fetching: boolean;
  resuming: boolean;
}): boolean {
  return input.loading || input.missing || input.syncState === "cached" ||
    input.fetching || input.resuming;
}

/** Whether older() must join the newest read instead of starting another:
 * no baseline yet, and a newest read is in flight or a clockless preview is
 * painted in place of one. */
export function olderJoinsNewestRead(input: {
  hasBaseline: boolean;
  fetching: boolean;
  syncState: TranscriptSyncState;
}): boolean {
  return !input.hasBaseline &&
    (input.fetching || input.syncState === "cached");
}

interface TranscriptEdge {
  scrollTop: number;
  viewportHeight: number;
  contentHeight?: number;
  following?: boolean;
}

export function viewportUnderfilled(edge: TranscriptEdge): boolean {
  return edge.viewportHeight > 0 && edge.contentHeight !== undefined &&
    edge.contentHeight <= 2 * edge.viewportHeight;
}

export function shouldPrefetchOlderEdge(
  input: TranscriptEdge & {
    hasOlder: boolean;
    exhausted: boolean;
    loading: boolean;
    paging: boolean;
  },
): boolean {
  return input.hasOlder && !input.exhausted && !input.loading &&
    !input.paging &&
    input.viewportHeight > 0 &&
    input.scrollTop <= Math.max(input.viewportHeight, 400);
}

/** A reader at the top boundary has explicit demand for older history. */
export function shouldShowTopEdgePaging(
  input: TranscriptEdge & {
    hasOlder: boolean;
    exhausted: boolean;
    loading: boolean;
  },
): boolean {
  return input.hasOlder && !input.exhausted && !input.loading &&
    !input.following && input.viewportHeight > 0 && input.scrollTop <= 1;
}

/** Show visible paging status only for explicit user paging, explicit gap
 * bridges, or an empty view; automatic background reserve fills stay silent
 * when messages are already painted. */
export function shouldShowPagingStatus(input: {
  automatic: boolean;
  gapKey?: string;
  messageCount: number;
}): boolean {
  return !input.automatic || !!input.gapKey || input.messageCount === 0;
}

/** Replace any clockless cached preview with the server's authoritative held
 * window, pruning retired rows while preserving browser-held Sends. */
export function applyAuthoritativeHeldPreview(
  projection: Pick<TranscriptProjection, "reconcile" | "retain">,
  items: readonly Message[],
): boolean {
  if (!items.length) {
    projection.retain(new Set());
    return false;
  }
  projection.reconcile(items);
  projection.retain(new Set(items.map((item) => item.id)));
  return true;
}

/** Snapshot the newest committed, materialized messages for LocalCache storage. */
export function newestCommittedWindow(
  projection: Pick<
    TranscriptProjection,
    "state" | "committed" | "materialized"
  >,
  limit = MESSAGE_WINDOW_SIZE,
): Message[] {
  const ids = projection.state.messageIDs.filter((id) =>
    projection.committed(id) && projection.materialized(id)
  );
  const slice = ids.length > limit ? ids.slice(-limit) : ids;
  return slice.map((id) => projection.state.messagesByID[id]);
}

/** Whether a live content op should schedule a debounced LocalCache write.
 * Covers user/assistant/context terminal commits AND committed part/clock
 * mutations so trailing response parts persist into LocalCache. */
export function shouldScheduleCacheSave(
  event: ContentOp,
  unsaved: boolean,
  isCommittedMessage: (messageID: string) => boolean = () => true,
): boolean {
  if (event.op === "message.upsert") {
    const { message } = event;
    if (!isCommittedMessage(message.id)) return false;
    if (message.role === "user" && !message.inbox) return true;
    if (isAssistantTerminal(message)) return true;
    if (
      (message.role === "context" || message.role === "assistant") &&
      (message.runStatus?.state === "done" ||
        message.runStatus?.state === "failed")
    ) {
      return true;
    }
    return false;
  }
  if (
    event.op === "part.upsert" ||
    event.op === "part.blocks" ||
    event.op === "part.remove" ||
    event.op === "message.clock"
  ) {
    return unsaved && isCommittedMessage(event.messageID);
  }
  return event.op === "message.remove" ||
    event.op === "session.selection" ||
    event.op === "session.revert";
}

/** Whether a live content op represents a confirmed terminal turn cut that
 * should flush LocalCache immediately (after `lastClock` advances) so continuous
 * streaming cannot indefinitely postpone the 500ms debounce timer. */
export function shouldFlushCacheNow(
  event: ContentOp,
  isCommittedMessage: (messageID: string) => boolean = () => true,
): boolean {
  if (event.op === "session.error") {
    return Boolean(event.error) || event.errorState !== undefined;
  }
  if (event.op === "message.upsert") {
    const { message } = event;
    if (!isCommittedMessage(message.id)) return false;
    return (message.role === "context" || message.role === "assistant") &&
      (message.runStatus?.state === "done" ||
        message.runStatus?.state === "failed");
  }
  return false;
}

export function mergeQuestionTurns(
  retained: MessagePage["questionTurns"],
  page: Pick<MessagePage, "questionTurns" | "turns">,
): MessagePage["questionTurns"] {
  if (!retained?.length) return page.questionTurns;
  const updated = new Set(Object.keys(page.turns));
  const turns = [
    ...retained?.filter(({ turnID }) => !updated.has(turnID)) ?? [],
    ...page.questionTurns ?? [],
  ];
  return turns.length ? turns : undefined;
}

export interface TranscriptServerHead {
  clock?: ContentClock;
  messageID?: string;
  updatedAt?: number;
}

/** Whether `candidate` is strictly newer than `baseline` (or starts a new epoch). */
export function isClockNewer(
  candidate: ContentClock,
  baseline: ContentClock,
): boolean {
  return candidate.epoch !== baseline.epoch || candidate.seq > baseline.seq;
}

/** Whether a received `content.head` watermark advances past the previously recorded head. */
export function isServerHeadNewer(
  next: TranscriptServerHead,
  previous: TranscriptServerHead | undefined,
): boolean {
  if (!previous) return true;
  if (next.clock && previous.clock) {
    if (next.clock.epoch !== previous.clock.epoch) return true;
    if (next.clock.seq !== previous.clock.seq) {
      return next.clock.seq > previous.clock.seq;
    }
    if (next.messageID && next.messageID !== previous.messageID) return true;
    if (
      next.updatedAt !== undefined &&
      (previous.updatedAt === undefined || next.updatedAt > previous.updatedAt)
    ) return true;
    return false;
  }
  if (next.clock && !previous.clock) return true;
  if (!next.clock && previous.clock) {
    return (next.updatedAt !== undefined && previous.updatedAt !== undefined &&
      next.updatedAt > previous.updatedAt) ||
      (!!next.messageID && next.messageID !== previous.messageID);
  }
  if (next.updatedAt !== undefined && previous.updatedAt !== undefined) {
    return next.updatedAt > previous.updatedAt ||
      (next.updatedAt === previous.updatedAt && !!next.messageID &&
        next.messageID !== previous.messageID);
  }
  if (next.messageID && next.messageID !== previous.messageID) return true;
  return next.updatedAt !== undefined && previous.updatedAt === undefined;
}

/** Single watermark owner deciding whether a transcript's local projection
 * lags behind the server's latest `content.head` metadata. */
export function isTranscriptBehind(
  localClock: ContentClock | undefined,
  serverHead: TranscriptServerHead | undefined,
  hasMessage: (messageID: string) => boolean = () => false,
): boolean {
  if (!serverHead) return false;
  if (serverHead.clock) {
    if (!localClock) return true;
    return isClockNewer(serverHead.clock, localClock);
  }
  if (serverHead.messageID) {
    return !hasMessage(serverHead.messageID);
  }
  return true;
}

export type NewerMessagesWaitReason =
  | "retry"
  | "policy"
  | "resume"
  | "connection"
  | "lane";

/** Single state owner for tail newer-message synchronization. Leaving
 * "loading" always transitions to "idle", "waiting", or "failed". */
export type NewerMessagesState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "waiting"; reason: NewerMessagesWaitReason; attempt?: number }
  | { kind: "failed"; failure?: FailureValue; retry(): Promise<void> };

/** Whether a newer-message read is currently running or queued on the admission
 * lane. Shared by supersession cleanup and idle-prefetch admission so loading
 * and lane waits cannot drift. */
export function isNewerReadInProgress(state: NewerMessagesState): boolean {
  return state.kind === "loading" ||
    (state.kind === "waiting" && state.reason === "lane");
}

export type ReconciledNewerOutcome =
  | { kind: "up-to-date"; serverHead: undefined; behind: false }
  | { kind: "read-again"; serverHead: TranscriptServerHead; behind: true }
  | { kind: "retry"; serverHead: TranscriptServerHead; behind: true };

export interface ReconcileNewerPageInput {
  serverHead: TranscriptServerHead | undefined;
  headAtStart: TranscriptServerHead | undefined;
  nextClock: ContentClock;
  /** Epochs this client had already seen before `serverHead` arrived. */
  epochsBeforeHead?: ReadonlySet<string>;
  priorOwner?: string;
  nextOwner?: string;
  /** Whether the read was sent/admitted after `serverHead` arrived. */
  readSentAfterHead: boolean;
  hasMessage?: (messageID: string) => boolean;
}

/** Decide whether an accepted complete newest page settles a pending server
 * head, needs an immediate follow-up read, or must retry with backoff.
 *
 * ContentReplay only counts up within an epoch, and a page's clock is sealed
 * at the end of the read. A read sent after a head arrived therefore returns
 * the head's sequence or a higher one; a lower sequence in the same epoch means
 * the page is older than the head (a real message may be missing), so a lower
 * sequence never disproves a head. */
export function reconcileNewerPage(
  input: ReconcileNewerPageInput,
): ReconciledNewerOutcome {
  const head = input.serverHead;
  if (!head) {
    return { kind: "up-to-date", serverHead: undefined, behind: false };
  }
  const unchanged = head === input.headAtStart;
  const newerArrived = !unchanged && isServerHeadNewer(head, input.headAtStart);
  const nextEpoch = input.nextClock.epoch;
  const seenBeforeHead = (epoch: string) =>
    input.epochsBeforeHead?.has(epoch) ?? false;

  // Head without a clock: an unchanged head was covered by this read; a head
  // that arrived mid-flight clears if already materialized, otherwise reads again.
  if (!head.clock) {
    if (unchanged) {
      return { kind: "up-to-date", serverHead: undefined, behind: false };
    }
    if (head.messageID && input.hasMessage?.(head.messageID)) {
      return { kind: "up-to-date", serverHead: undefined, behind: false };
    }
    return { kind: "read-again", serverHead: head, behind: true };
  }

  // Same epoch: at or above head.clock.seq is up to date even if head.messageID
  // is absent (queued prompt, hidden, or remapped record). Lower seq never
  // disproves a head: read again if a newer head arrived mid-flight, else retry.
  if (head.clock.epoch === nextEpoch) {
    if (input.nextClock.seq >= head.clock.seq) {
      return { kind: "up-to-date", serverHead: undefined, behind: false };
    }
    return newerArrived
      ? { kind: "read-again", serverHead: head, behind: true }
      : { kind: "retry", serverHead: head, behind: true };
  }

  // Different epoch: owner replacement retires an unchanged head.
  if (
    unchanged &&
    input.priorOwner !== undefined &&
    input.nextOwner !== undefined &&
    input.priorOwner !== input.nextOwner
  ) {
    return { kind: "up-to-date", serverHead: undefined, behind: false };
  }
  // A late head from an epoch already retired before this unseen page epoch is
  // superseded by the replacement stream.
  if (seenBeforeHead(head.clock.epoch) && !seenBeforeHead(nextEpoch)) {
    return { kind: "up-to-date", serverHead: undefined, behind: false };
  }
  // A newer head in another epoch arrived during the read: read again.
  if (newerArrived) {
    return { kind: "read-again", serverHead: head, behind: true };
  }
  // Read sent after the head arrived, and page epoch was never seen before the
  // head: the server replaced the stream, so this page is up to date.
  if (input.readSentAfterHead && !seenBeforeHead(nextEpoch)) {
    return { kind: "up-to-date", serverHead: undefined, behind: false };
  }
  // Page came from an epoch seen before the head (or a read sent before it):
  // old page, keep the head and retry.
  return { kind: "retry", serverHead: head, behind: true };
}

export interface FollowUpCatchupInput {
  behind: boolean;
  temperature: Temperature;
  fetching: boolean;
  missing: boolean;
  cause: string;
  serverHead: TranscriptServerHead | undefined;
  headAtStart: TranscriptServerHead | undefined;
}

/** Whether a reconnect/resume miss on a warm background transcript should defer
 * to the content.head / idle-prefetch / catch-up-on-switch-back path instead of
 * firing an immediate `session.messages` read storm. */
export function shouldDeferBackgroundResumeMiss(input: {
  temperature: Temperature;
  hasBaseline: boolean;
  contentHead: boolean;
}): boolean {
  return input.temperature === "warm" && input.hasBaseline && input.contentHead;
}

/** Whether a settled newest-page read should immediately trigger one follow-up
 * catch-up read because a newer head arrived mid-flight while on screen (or a
 * background prefetch was promoted to screen). */
export function shouldFollowUpCatchup(input: FollowUpCatchupInput): boolean {
  return input.behind &&
    input.temperature === "screen" &&
    !input.fetching &&
    !input.missing &&
    input.serverHead !== undefined &&
    (input.cause === "prefetch" ||
      (input.serverHead !== input.headAtStart &&
        isServerHeadNewer(input.serverHead, input.headAtStart)));
}

export interface TranscriptState {
  questionTurns?: MessagePage["questionTurns"];
  presence: TranscriptPresence;
  /** Last insertion proven by its producing projection publication. */
  insertion?: TranscriptInsertion;
  appendRevision?: number;
  temperature: Temperature;
  revision: number;
  /** Counts authoritative newest-page / resume reconciliations for this transcript. */
  headRevision?: number;
  messageIDs: string[];
  messagesByID: Record<string, Message>;
  replyIDs: string[];
  repliesByID: Record<string, TranscriptReply>;
  queuedIDs: Set<string>;
  queuedInboxIDs: Set<string>;
  records: import("./activity-spans.ts").RecordProjection;
  turnPathCollapse: import("./turn-path-collapse.ts").TurnPathCollapseState;
  gaps: readonly TranscriptGapState[];
  olderCursor: MessageCursor | null;
  pageLoading: boolean;
  load?: LoadCoverage;
  pageError?: FailureValue;
  retryOlderPage?(): Promise<void>;
  session?: ContentSession;
  recovering: MessagePage["recovering"];
  view?: "content" | "deleted";
  catalogReady?: boolean;
  deleted?: IndexEntry;
  selection?: Selection;
  info?: ContentSession;
  clock?: ContentClock;
  serverHead?: TranscriptServerHead;
  behind: boolean;
  loadingNewer: boolean;
  newerMessages: NewerMessagesState;
  version?: TranscriptVersion;
  latestPrompt?: LatestPrompt;
  content: ContentState;
  loading: boolean;
  paging: boolean;
  exhausted: boolean;
  /** Missing baselines retain live operations until a successful recovery. */
  continuity: "loading" | "ready" | "missing";
  /** Clockless previews ("cached") paint immediately while awaiting live sync. */
  syncState: TranscriptSyncState;
  /** A retained boundary allows painting last-good bodies, not live reads. */
  retainedPreview?: true;
  error?: FailureValue;
}
export type ToolPart = Extract<Part, { kind: "tool" }>;
export type ToolCompletionSource = (
  listener: (part: ToolPart) => void,
) => () => void;
export interface TranscriptOwner {
  created(receipt: ContentSession): void;
  send?(value: import("./pending-send.ts").PendingSend): void;
  cancelSend?(messageID: string, withdrawn?: boolean): void;
  readonly deliveryDiagnostics?: ContentDeliveryDiagnostics;
  progress?(): ProgressDisplay;
  state: TranscriptState;
  readonly projection: TranscriptProjection;
  readonly interaction: TranscriptInteraction;
  /** Detached explicit archive demand, admitted by the canonical body owner.
   * Does not replace the live viewport's paging boundary or projection. */
  snapshotPage(
    before?: string,
    signal?: AbortSignal,
    scope?: import("@otk/protocol").MessageSnapshotScope,
  ): Promise<MessagePage>;
  prepareSource?(
    messageID: string,
    text: (part: Part) => string | undefined,
  ): Promise<void> | undefined;
  residentSource?(
    messageID: string,
    text: (part: Part) => string | undefined,
  ): string | undefined;
  /** Exact native source behind a plugin-owned reference, read on demand. */
  /** Borrow one Source resource for this reference's current content lifetime. */
  nativeSource?(
    ref: string,
  ): NativeSourceOwner;
  /** Borrow one on-demand detail resource for a collapsed tool part. */
  toolDetail?(
    messageID: string | undefined,
    partID: string,
  ): ToolDetailOwner;
  subscribe(listener: (state: TranscriptState) => void): () => void;
  /** Live completions in this open lifetime; snapshots/paging are silent. */
  onToolCompleted(
    selection: Selection,
    listener: (part: ToolPart) => void,
  ): () => void;
  temperature(value: Temperature, retained?: boolean): void;
  seedCachedPreview?(preview: TranscriptPreview, asScreen?: boolean): void;
  clearCachedPreview?(): void;
  /** Save now if anything changed since the last save. */
  flushCache?(): void;
  selected(value: boolean): void;
  viewport(value: TranscriptRange | undefined): void;
  prefetchOlder?(edge: TranscriptEdge | undefined): void;
  ensure(messageID: string, signal?: AbortSignal): Promise<void>;
  /** Join current newest-page/live-tail authority, never walk older cursors. */
  latest(signal?: AbortSignal): Promise<void>;
  /** Coalesced read-only recovery of missing correlated send identities. */
  reconcile(messageIDs: readonly string[]): Promise<void>;
  pin(keys: readonly string[]): () => void;
  prefetchHead?(): Promise<void>;
  refetch(): Promise<void>;
  receive(sidecarId: string, frame: ServerFrame): void;
  older(): Promise<void>;
  bridge(key?: string): Promise<void>;
  latestPrompt(): LatestPrompt | undefined;
  usesMetadata(ids: ReadonlySet<string>): boolean;
  stop(): void;
}
/** Opened Source folds in one transcript lifetime, each a bounded preview. */
const SOURCE_RESULTS = 64;
/** Expanded collapsed tool details kept in memory per transcript lifetime. */
const TOOL_DETAIL_RESULTS = 128;
const missingMessage = () =>
  new RequestFailure({
    code: "message.missing",
    retry: "none",
    diagnosticID: randomID(),
  });
export type SupersededReadResolution =
  | { kind: "schedule-successor" }
  | { kind: "schedule-recovery" }
  | { kind: "clear-loading-retained" }
  | { kind: "clear-loading-missing" }
  | { kind: "noop" };

export interface PagingOperationLike {
  abort: AbortController;
  waitingForNewest: boolean;
}

/** True only when the current paging operation is waiting for a running newest
 * read. Waiting state belongs to the operation object so a stale retired
 * operation cannot clear or affect a replacement's wait. */
export function isPagingWaitingForNewest(
  current: PagingOperationLike | undefined,
): boolean {
  return current?.waitingForNewest === true;
}

/** True when a paging operation was retired (aborted by `retirePaging()`).
 * Distinguishes retirement from normal completion: a finished operation is not
 * retired and may still run late transcript-level callbacks (such as repairing
 * the head when a streamed page is superseded). */
export function isPagingRetired(op: PagingOperationLike): boolean {
  return op.abort.signal.aborted;
}

/** True only when the transcript is whole (neither missing continuity nor
 * behind the server head), so a completed read may reset the retry schedule. */
export function shouldResetReadRetry(input: {
  missing: boolean;
  behind: boolean;
}): boolean {
  return !input.missing && !input.behind;
}

export type NewestCause =
  | "open"
  | "resume"
  | "recovery"
  | "invalidated"
  | "resync"
  | "resume-miss"
  | "latest"
  | "send"
  | "retry"
  | "head-repair"
  | "catchup"
  | "prefetch";

/** True when a newest read is an automatic head catch-up or recovery rather
 * than an explicit replacement/open/invalidation, so an active older-page read,
 * scheduled older retry, or older-page failure should be preserved across it. */
export function shouldDeferPagingForNewest(cause: NewestCause): boolean {
  return cause === "catchup" || cause === "prefetch" || cause === "recovery" ||
    cause === "resume-miss";
}

/** Decide the next `error`, `pageError`, and `retryOlderPage` values when an
 * older-page read fails, preserving any existing newest/continuity error and
 * keeping its Retry aimed at the newest read while deferring the older load. */
export function nextOlderPageFailureError(input: {
  recover: boolean;
  missing: boolean;
  existingError: FailureValue | undefined;
  existingPageError: FailureValue | undefined;
  olderFailure: FailureValue;
  retryPage: (() => Promise<void>) | undefined;
}): {
  error: FailureValue | undefined;
  pageError: FailureValue | undefined;
  retryOlderPage: (() => Promise<void>) | undefined;
  deferOlderRetry: boolean;
} {
  if (input.missing && input.existingPageError !== undefined) {
    return {
      error: input.existingError,
      pageError: input.existingPageError,
      retryOlderPage: undefined,
      deferOlderRetry: input.retryPage !== undefined,
    };
  }
  if (input.recover) {
    return {
      error: undefined,
      pageError: undefined,
      retryOlderPage: input.retryPage,
      deferOlderRetry: input.retryPage !== undefined,
    };
  }
  return {
    error: input.olderFailure,
    pageError: input.olderFailure,
    retryOlderPage: input.retryPage,
    deferOlderRetry: false,
  };
}

/** Decide how an in-flight read settles when its signal aborted or another
 * read replaced `boundaryRead`. A displaced newest read counts as superseded
 * (routing through the existing superseded path), never as a page error. */
export function boundaryReadReplacementOutcome(input: {
  aborted: boolean;
  reason: unknown;
  before: string | undefined;
  witness: TranscriptReadWitness;
}): TranscriptReadOutcome<never> {
  if (!input.aborted && input.before === undefined) {
    return supersededTranscript(input.witness);
  }
  return {
    kind: "failed",
    reason: input.reason ??
      new DOMException("Message boundary was replaced", "AbortError"),
  };
}

export type ScreenWakeAction =
  | "wait-resume"
  | "noop"
  | "recover-pending-now"
  | "catchup-reset"
  | "recovery-reset"
  | "catchup"
  | "recovery";

/** Decide what `wakeScreen()` should do on a screen temperature application.
 * Selecting a session (temperature changing to "screen") is a recovery event
 * and reads at once. Reapplying "screen" while already on screen (for example
 * from ordinary Inbox updates via `reconcile()`) never touches an armed retry,
 * its count or `newerRetryCapped`, and only starts a read when nothing runs
 * and nothing is scheduled. */
export function decideScreenWake(input: {
  selectedNow: boolean;
  resuming: boolean;
  fetching: boolean;
  retryScheduled: boolean;
  hasPendingRecovery: boolean;
  missing: boolean;
  behind: boolean;
  hasPageError: boolean;
  hasPolicy: boolean;
}): ScreenWakeAction {
  if (input.resuming) return "wait-resume";
  if (input.fetching || input.hasPageError) return "noop";
  if (input.selectedNow) {
    if (input.missing && input.hasPendingRecovery) {
      return "recover-pending-now";
    }
    if (input.behind) return "catchup-reset";
    if (input.missing && input.hasPolicy) return "recovery-reset";
    return "noop";
  }
  if (input.retryScheduled || input.hasPendingRecovery) return "noop";
  if (input.behind) return "catchup";
  if (input.missing && input.hasPolicy) return "recovery";
  return "noop";
}

/** Fence the local resume flag against the connection's pending authority. */
export function isTranscriptResumingActive(
  localResuming: boolean,
  connectionResuming: boolean | undefined,
): boolean {
  return localResuming && connectionResuming !== false;
}

export interface ReconcileSettledNewerInput {
  current: NewerMessagesState;
  behind: boolean;
  temperature: Temperature;
  selected: boolean;
  refused: boolean;
  deleted: boolean;
  resuming: boolean;
  hasPolicy: boolean;
  policyWaitReason: NewerMessagesWaitReason;
  retryScheduled: boolean;
  retryAttempt: number;
  retryCapped: boolean;
  hasPageError: boolean;
  retry: () => Promise<void>;
}

export type SettledNewerDecision =
  | { kind: "set"; state: NewerMessagesState }
  | { kind: "clear-behind" }
  | { kind: "recover" };

/** Reconcile only after all reads and queued wakes settle. A behind screen
 * transcript must have an authentic wait/failure or request recovery, not idle. */
export function reconcileSettledNewerMessages(
  input: ReconcileSettledNewerInput,
): SettledNewerDecision {
  if (input.refused || input.deleted) {
    return input.behind
      ? { kind: "clear-behind" }
      : { kind: "set", state: { kind: "idle" } };
  }
  if (!input.selected || !input.behind || input.temperature !== "screen") {
    return { kind: "set", state: { kind: "idle" } };
  }
  if (input.resuming) {
    return { kind: "set", state: { kind: "waiting", reason: "resume" } };
  }
  if (!input.hasPolicy) {
    return {
      kind: "set",
      state: { kind: "waiting", reason: input.policyWaitReason },
    };
  }
  if (input.retryCapped) {
    return {
      kind: "set",
      state: {
        kind: "failed",
        failure: input.current.kind === "failed"
          ? input.current.failure
          : undefined,
        retry: input.retry,
      },
    };
  }
  if (input.retryScheduled) {
    return {
      kind: "set",
      state: {
        kind: "waiting",
        reason: "retry",
        attempt: Math.max(1, input.retryAttempt),
      },
    };
  }
  if (input.hasPageError) {
    return {
      kind: "set",
      state: {
        kind: "failed",
        failure: input.current.kind === "failed"
          ? input.current.failure
          : undefined,
        retry: input.retry,
      },
    };
  }
  return { kind: "recover" };
}

/** Decide how a superseded transcript read settles so loading is never orphaned
 * without a successor and a populated transcript missing continuity or still
 * behind the server never silently freezes as "ready". */
export function decideSupersededReadResolution(input: {
  witnessAdvanced: boolean;
  loading: boolean;
  loadingNewer?: boolean;
  hasContentOrBaseline: boolean;
  needsRecovery?: boolean;
}): SupersededReadResolution {
  if (input.witnessAdvanced) return { kind: "schedule-successor" };
  if (input.needsRecovery) return { kind: "schedule-recovery" };
  if (!input.loading && !input.loadingNewer) return { kind: "noop" };
  return input.hasContentOrBaseline
    ? { kind: "clear-loading-retained" }
    : { kind: "clear-loading-missing" };
}

/** A read failure's notice cause: what failed, whatever the attempt. The
 * Session Directory's refusal carries its revision, and a dismissal is stored
 * on the Directory against it. */
export function readFailureNotice(
  cause: unknown,
  actionLabel: string,
  acknowledgeMissing: (revision: string) => void,
): {
  cause: string;
  revision?: string;
  acknowledge?: () => void;
  reason?: (count: number) => string;
} {
  const failure = cause instanceof RequestFailure ? cause.failure : undefined;
  const notice = {
    cause: JSON.stringify(["read", failure?.code ?? "local", actionLabel]),
  };
  const revision = isSessionMissing(cause)
    ? failure?.facts?.revision
    : undefined;
  return revision === undefined ? notice : {
    ...notice,
    revision,
    acknowledge: () => acknowledgeMissing(revision),
    reason: sessionMissingReason,
  };
}

export function isTransientTranscriptReadFailure(
  cause: unknown,
  deadlineAborted = false,
): boolean {
  if (isSessionMissing(cause)) return false;
  if (deadlineAborted) return true;
  if (cause instanceof RequestFailure) {
    return cause.failure.code === "native.unavailable" ||
      cause.failure.retry === "same-intent";
  }
  return cause instanceof Error &&
    (cause.name === "TimeoutError" || cause.name === "NetworkError" ||
      /\b(?:timed? ?out|network(?:error| (?:connection|request|error))|failed to fetch|fetch failed|connection (?:closed|lost|reset|refused|dropped)|socket hang up)\b/i
        .test(cause.message));
}

export function transcriptReadFailureDisposition(input: {
  cause: unknown;
  temperature: Temperature;
  deadlineAborted?: boolean;
}): "terminal-missing" | "transient-silent" | "surface" {
  if (isSessionMissing(input.cause)) return "terminal-missing";
  if (
    input.temperature !== "screen" ||
    isTransientTranscriptReadFailure(input.cause, input.deadlineAborted)
  ) return "transient-silent";
  return "surface";
}

/** Shared client request timeout for transcript reads and unanswered resumes. */
export const TRANSCRIPT_READ_DEADLINE_MS = 75_000;
/** Cap for automatic transcript retry backoff delays. */
export const TRANSCRIPT_RETRY_CAP_MS = 15_000;

export function transcriptRetryDelayMs(
  attempt: number,
  baseMs: number,
): number {
  return Math.min(
    baseMs * 2 ** Math.min(attempt, 4),
    TRANSCRIPT_RETRY_CAP_MS,
  );
}

/** Whether automatic retry backoff has reached its maximum delay cap. Once at
 * the cap, newer-message state turns into "failed" with Retry while automatic
 * retries continue behind it. */
export function isTranscriptRetryDelayCapped(
  attempt: number,
  baseMs: number,
): boolean {
  const cap = Math.min(baseMs * 2 ** 4, TRANSCRIPT_RETRY_CAP_MS);
  return transcriptRetryDelayMs(attempt, baseMs) >= cap;
}

export function createTranscript(
  target: BodyTarget,
  connection: (id: string) => SidecarConnection,
  entry: (sidecarId: string, id: string) => IndexEntry | undefined,
  acquire: <T>(read: () => Promise<T>, signal: AbortSignal) => Promise<T>,
  factory: StateFactory = createState,
  policy: () => MessagePolicy | undefined = () =>
    connection(target.sidecarId).messages,
  entities?: EntityStateStore,
  disclosures?: Disclosures,
  retireScope?: (scope: string) => void,
  reportOperation?: import("./failure-features.ts").OperationReportPort,
  verdicts?: SessionVerdicts,
  cache?: LocalCache,
  onSessionOwner?: (target: BodyTarget, owner: string) => void,
  environment: ClientEnvironment = browserEnvironment(),
  onResumeRetired?: () => void,
): TranscriptOwner {
  // This transcript owns its read failures (plan decision 3): one notice
  // cause per failure kind, retired when a read of this session succeeds.
  let readNotice: (() => void) | undefined;
  let directoryNotice: (() => void) | undefined;
  const retireReadNotice = () => {
    readNotice?.();
    readNotice = undefined;
  };
  function retireDirectoryNotice(): void {
    directoryNotice?.();
    directoryNotice = undefined;
  }
  type FailedRead = Extract<TranscriptReadOutcome<never>, { kind: "failed" }>;
  function handleReadFailure(
    cause: unknown,
    actionLabel: string,
    automatic = false,
  ): ReturnType<typeof transcriptReadFailureDisposition> {
    const disposition = transcriptReadFailureDisposition({
      cause,
      temperature: automatic ? "warm" : state.temperature,
    });
    if (disposition === "transient-silent") return disposition;
    if (disposition === "terminal-missing") {
      verdicts?.refuse(target, cause);
      stopReading();
    } else retireReadNotice();
    const retire = reportOperation?.(
      operationFailure(cause, {
        facts: {
          actionLabel,
          target: {
            ...target,
            label: entry(target.sidecarId, target.sessionID)?.title,
          },
        },
        notice: readFailureNotice(
          cause,
          actionLabel,
          (revision) =>
            void connection(target.sidecarId).rpc.call(
              "sessions.acknowledgeMissing",
              { sessionID: target.sessionID, revision },
            ).catch(() => {}),
        ),
      }),
    );
    // A warm Directory refusal itself ends read demand. Its revision remains
    // dismissible on the Directory even after the refused warm reader leaves.
    if (disposition === "terminal-missing" && state.temperature !== "screen") {
      retireDirectoryNotice();
      directoryNotice = retire || undefined;
    } else {
      readNotice = retire || undefined;
    }
    return disposition;
  }
  /** No recovery, resubscription or reacquisition after a refusal. */
  function stopReading(): void {
    resetReadRetry();
    clearResumeTimer();
    retireReadNotice();
    controller?.abort();
    retirePaging();
    if (selected && subscribed) {
      connection(selected.sidecarId).subscribe(selected.sessionID, false);
    }
    subscribed = false;
  }
  function reportSessionMetadata(info: ContentSession) {
    if (info.owner) onSessionOwner?.(target, info.owner);
    for (const notice of info.notices ?? []) {
      if (notice.code === "queued-messages.unsupported") continue;
      const options = {
        facts: {
          target: { ...target, directory: info.directory, label: info.title },
        },
        severity: "quiet" as const,
      };
      const cause = new RequestFailure(notice);
      reportOperation?.(operationFailure(cause, options));
    }
  }
  const requests = connection(target.sidecarId).attention;
  const requestEntry = (id: string) => entry(target.sidecarId, id);
  const projection = createTranscriptProjection();
  const acquired = createAcquiredRange();
  const deliveryDiagnostics = new ContentDeliveryDiagnostics("browser");
  const sources = createNativeSources({
    target,
    reportOperation,
    messages: () => projection.state.messagesByID,
    load: (ref, signal) =>
      connection(target.sidecarId).rpc.call("source.get", {
        sessionID: target.sessionID,
        ref,
      }, signal),
    limit: SOURCE_RESULTS,
  });
  const toolDetails = createToolDetails({
    target,
    reportOperation,
    messages: () => projection.state.messagesByID,
    load: (messageID, partID, signal) =>
      connection(target.sidecarId).rpc.call("session.part", {
        sessionID: target.sessionID,
        messageID,
        partID,
      }, signal),
    limit: TOOL_DETAIL_RESULTS,
  });
  const readProgress = createProgress(factory, environment);
  let readFacts: import("@otk/protocol").ProgressFacts | undefined;
  let readLabel = "Loading messages";
  let boundaryRead: {
    intent: import("./requests.ts").ClientIntent;
    signal: AbortSignal;
    epoch: number;
    before?: string;
    revision: number;
    generation?: string;
    streamed?: boolean;
    replayStart?: number;
    retainedPreview?: true;
    painted?: boolean;
    prompt?: string;
    complete?: MessagePage & { load: LoadCoverage };
    /** Bodies this read told the server it need not send. */
    offered?: ReadonlyMap<string, Message>;
    deliver?(page: MessagePage & { load: LoadCoverage }): void;
  } | undefined;
  const bodies = createBodyWitness();
  /** Put offered bodies back where the server left them out. */
  const restoreBodies = <
    T extends { items: Message[]; bodies?: MessageBodyDigest[] },
  >(value: T, offered: ReadonlyMap<string, Message> = new Map()):
    | T
    | undefined => {
    const items = restoreKnownBodies(
      value.items,
      value.bodies,
      (id, digest) => bodies.held(offered, id, digest),
    );
    return items && { ...value, items };
  };
  /** Digests describe wire bodies: note them before live changes apply. */
  const noteBodies = (
    wire: readonly Message[],
    list: Iterable<MessageBodyDigest> = [],
  ) => {
    const digests = new Map(list);
    for (const message of digests.size ? wire : []) {
      bodies.note(
        projection.state.messagesByID[message.id],
        message,
        digests.get(message.id),
      );
    }
  };
  let boundarySettlement:
    | {
      signal: AbortSignal;
      done: Promise<void>;
      waitingForCoverage(): boolean;
    }
    | undefined;
  const coverage = (load: LoadCoverage): boolean => {
    const pending = boundaryRead;
    if (
      !pending || load.id !== pending.intent.key ||
      load.scope.kind !== "session-messages" ||
      load.scope.sessionID !== target.sessionID ||
      load.boundary.kind !== "page" ||
      load.boundary.before !== pending.before ||
      load.boundary.limit !== MESSAGE_PAGE_SIZE ||
      load.revision <= pending.revision ||
      pending.generation && load.generation !== pending.generation
    ) return false;
    pending.revision = load.revision;
    if (load.generation !== "pending") pending.generation = load.generation;
    setState((draft) => {
      draft.load = load;
    });
    return true;
  };
  const readStage = (
    phase: "queued" | "reading" | "ready",
    generation: string,
    messages = 0,
  ) => {
    const now = environment.now();
    readFacts = {
      generation,
      phase,
      eligible: null,
      completed: 0,
      queued: phase === "queued" ? 1 : 0,
      chunks: phase === "ready" ? 1 : 0,
      messages,
      activeMs: 0,
      started: readFacts?.generation === generation ? readFacts.started : now,
      advanced: now,
      wait: phase === "reading"
        ? (readLabel === "Loading messages"
          ? "waiting for the newest page"
          : "waiting for an earlier page")
        : undefined,
    };
    readProgress.receive("page", readFacts);
  };
  const promotePaging = () => {
    if (state.paging) return;
    readLabel = "Loading earlier messages";
    if (!readProgress.display("page", readLabel).busy) {
      readStage("reading", `${generation}:${load}:older:top`);
    }
    setState((draft) => {
      draft.paging = true;
    });
  };
  const finishCoverage = () => {
    const pending = boundaryRead, page = pending?.complete;
    if (!pending?.painted || !page) return;
    if (pending.signal.aborted) return;
    pending.complete = undefined;
    if (
      !state.version ||
      compareTranscriptVersion(page.version, state.version) !== 0
    ) return;
    if (!coverage(page.load)) return;
    setState((draft) => {
      // Completion advances scalar coverage only. Bodies and accepted live clocks
      // already belong to the atomic page/live reducer.
      projection.boundaries(
        Object.values(page.turns).map((turn) => turn.boundary),
      );
      draft.questionTurns = mergeQuestionTurns(draft.questionTurns, page);
      if (!draft.latestPrompt || draft.latestPrompt.id === pending.prompt) {
        draft.latestPrompt = page.prompt ?? draft.latestPrompt;
      }
      draft.info = page.session;
    });
    reportSessionMetadata(page.session);
    readRecovered();
    if (readFacts) readStage("ready", readFacts.generation, page.items.length);
    queueMicrotask(reserve);
  };
  const readBoundary = (
    before: string | undefined,
    signal: AbortSignal,
    retryRecovery = false,
    reading: () => void = () => {},
    streamedSuperseded?: (value: TranscriptSuperseded) => void,
    streamedFailure?: (cause: unknown) => void,
  ) => {
    const deadline = AbortSignal.timeout(TRANSCRIPT_READ_DEADLINE_MS);
    const requestSignal = AbortSignal.any([signal, deadline]);
    const sidecar = connection(target.sidecarId), rpc = sidecar.rpc;
    const intent = rpc.intent();
    const early = Promise.withResolvers<
      TranscriptReadOutcome<MessagePage & { load: LoadCoverage }>
    >();
    let pending: NonNullable<typeof boundaryRead> | undefined;
    // Atomic body delivery may paint early, but the admitted native read owns
    // its slot through metadata coverage. Otherwise warm bodies admit an
    // unbounded population of unfinished interactive metadata publications.
    const admit = () =>
      acquire(() => {
        requestSignal.throwIfAborted();
        reading();
        const request: NonNullable<typeof boundaryRead> = pending = {
          intent,
          signal: requestSignal,
          epoch: sidecar.viewEpoch,
          before,
          revision: -1,
          prompt: state.latestPrompt?.id,
          offered: sidecar.transcriptBodyDigests
            ? bodies.offer(
              projection.state.messageIDs.filter(projection.materialized)
                .map((id) => projection.state.messagesByID[id]),
              MESSAGE_WINDOW_SIZE,
            )
            : undefined,
          deliver: (value) => early.resolve({ kind: "current", value }),
        };
        boundaryRead = request;
        return rpc.call("session.messages", {
          sessionID: target.sessionID,
          before,
          ...(sidecar.transcriptReadOutcomes ? { readOutcome: true } : {}),
          ...(retryRecovery ? { retryRecovery: true } : {}),
          ...(request.offered ? { known: bodies.list(request.offered) } : {}),
        }, { intent, signal: requestSignal }).then((reply) => {
          if (requestSignal.aborted || boundaryRead !== request) {
            early.resolve(
              boundaryReadReplacementOutcome({
                aborted: requestSignal.aborted,
                reason: requestSignal.reason,
                before,
                witness: readWitness() ?? {
                  owner: readOwner(state.info?.owner),
                  version: authority ?? { generation: 0, revision: 0 },
                },
              }),
            );
            return;
          }
          if (isTranscriptSuperseded(reply)) return reply;
          const page = restoreBodies(reply, request.offered);
          if (!page) {
            // Forget the digests, so the next read asks for every body.
            bodies.clear();
            throw new DOMException(
              "The message page named a body this page no longer holds",
              "NetworkError",
            );
          }
          if (!request.streamed) {
            early.resolve({ kind: "current", value: page });
          } else {
            request.complete = page;
            finishCoverage();
          }
        });
      }, requestSignal);
    // Serialize pages in this lifetime through the final coverage, not just
    // through first paint. Waiting here does not reserve a shared read slot.
    const previous = boundarySettlement;
    const done =
      (previous && !previous.signal.aborted && previous.waitingForCoverage()
        ? previous.done.then(admit)
        : admit())
        .then((outcome) => {
          // A terminal RPC result can wake its consumer only after admission
          // has been returned. Streamed bodies still paint inside the permit.
          if (!outcome) return;
          if (outcome.kind === "superseded" && pending?.streamed) {
            if (boundaryRead === pending && !pending.signal.aborted) {
              streamedSuperseded?.(outcome);
            }
          } else early.resolve(outcome);
        })
        .catch((error) => {
          const cause = deadline.aborted && !signal.aborted
            ? new DOMException(
              "History is taking longer than expected. Retry messages.",
              "TimeoutError",
            )
            : error;
          const failed: FailedRead = { kind: "failed", reason: cause };
          if (!pending?.streamed) early.resolve(failed);
          else if (!signal.aborted && boundaryRead === pending) {
            if (readFacts) readStage("ready", readFacts.generation);
            streamedFailure?.(cause);
          }
        }).finally(() => {
          if (boundarySettlement?.done === done) boundarySettlement = undefined;
        });
    boundarySettlement = {
      signal,
      done,
      waitingForCoverage: () => pending?.streamed === true,
    };
    return early.promise;
  };
  const scope = sessionKey(target.sidecarId, target.sessionID);
  const interaction = createTranscriptInteraction(disclosures, scope);
  const helper = (
    id: string,
  ): import("@otk/protocol").HelperSummary | undefined => {
    const known = entry(target.sidecarId, id);
    return known?.deleted
      ? {
        state: "unavailable",
        revision: known.digest.revision,
        progress: { state: "unavailable" },
      }
      : known?.digest.helper;
  };
  const attach = (content: Omit<ContentState, "messages">): ContentState => {
    for (const kind of ["permissions", "questions", "forms"] as const) {
      Object.defineProperty(content, kind, {
        configurable: true,
        enumerable: true,
        get: () => requests[kind](target.sessionID, requestEntry),
      });
    }
    Object.defineProperty(content, "messages", {
      configurable: true,
      enumerable: true,
      get: projection.messages,
    });
    return content as ContentState;
  };
  const firstRetained = () =>
    projection.state.messagesByID[
      projection.state.messageIDs.find((id) => projection.committed(id))!
    ];
  // Source clocks may trail a page read. Updates can change the acquired range,
  // but only the cursor admits older history, including page-captured events.
  const outsideAcquiredRange = (
    op: ContentOp,
    first: Message | undefined,
    bounded: boolean,
  ) =>
    op.op === "message.upsert" && bounded && first &&
    !projection.state.messagesByID[op.message.id] &&
    compareMessages(op.message, first) < 0;
  const apply = (
    content: ContentState,
    op: ContentOp,
    uninterrupted = false,
  ): ContentState => {
    if (isAttentionOp(op)) {
      requests.receive(op);
      return attach(contentMetadata(content));
    }
    if (
      op.op === "message.upsert" && hasBaseline &&
      outsideAcquiredRange(op, firstRetained(), acquired.next !== null)
    ) return content;
    const retirePartFailure = (part: Part) => {
      retireFailureOccurrence(interaction.disclosures, part);
      if (part.kind === "external" && part.failure) {
        retireFailureOccurrence(interaction.disclosures, part.failure);
      }
      if (part.kind === "tool") {
        retireFailureOccurrence(interaction.disclosures, part.call);
      }
    };
    if (op.op === "part.remove") {
      const part = projection.state.messagesByID[op.messageID]?.parts.find(
        (part) => part.id === op.partID,
      );
      if (part) retirePartFailure(part);
      interaction.retireIdentity(op.partID);
    }
    const removedReply = op.op === "message.remove"
      ? projection.entry(op.messageID)?.key
      : undefined;
    if (op.op === "message.remove") {
      acquired.remove(op.messageID);
      interaction.retireIdentity(op.messageID);
      for (
        const part of projection.state.messagesByID[op.messageID]?.parts ?? []
      ) {
        retirePartFailure(part);
        interaction.retireIdentity(part.id);
      }
    }
    const previous = op.op === "part.upsert"
      ? projection.state.messagesByID[op.messageID]
      : undefined;
    // Native source can change even when its neutral presentation is equal.
    // Structural location, not decoding an opaque ref, identifies this owner.
    if (op.op === "message.upsert") {
      sources.changed(op.message.id, undefined, op.message);
      toolDetails.changed(op.message.id, undefined, op.message);
    } else if (
      "messageID" in op && op.messageID !== undefined &&
      ["part.upsert", "part.remove", "part.blocks", "message.clock"].includes(
        op.op,
      )
    ) {
      const partID = op.op === "part.upsert"
        ? op.part.id
        : "partID" in op
        ? op.partID
        : undefined;
      const nextPart = op.op === "part.upsert" ? op.part : undefined;
      sources.changed(op.messageID, partID, nextPart);
      toolDetails.changed(op.messageID, partID, nextPart);
    }
    const recordBefore = projection.state.records;
    const projected = projection.apply(op);
    if (op.op === "message.upsert" && projection.materialized(op.message.id)) {
      acquired.observe(op.message, uninterrupted);
    }
    // A native message may be one step of a reply. Retire the logical key
    // only when the reply itself is deleted, not when one step is removed.
    if (
      op.op === "message.remove" && removedReply !== undefined &&
      removedReply !== op.messageID &&
      !projection.state.repliesByID[removedReply]
    ) interaction.retireIdentity(removedReply);
    if (recordBefore !== projection.state.records) {
      const before = new Set(Object.values(recordBefore.parents).flat());
      const after = new Set(
        Object.values(projection.state.records.parents).flat(),
      );
      for (const key of before) {
        if (!after.has(key)) {
          interaction.retire(key);
          interaction.retireIdentity(key);
        }
      }
    }
    return projected
      ? attach(
        reduceRecovery(
          contentMetadata(content),
          op,
          op.op === "part.upsert" &&
            previous !== projection.state.messagesByID[op.messageID],
        ),
      )
      : attach(reduce({ ...contentMetadata(content), messages: [] }, op));
  };
  // Authority is owner-current, even with a deferred framework StateFactory.
  const currentStore = createState<TranscriptState>({
    presence: "unknown",
    temperature: "cold",
    revision: 0,
    headRevision: 0,
    messageIDs: [],
    messagesByID: {},
    replyIDs: [],
    repliesByID: {},
    queuedIDs: new Set(),
    queuedInboxIDs: new Set(),
    records: projection.state.records,
    turnPathCollapse: projection.state.turnPathCollapse,
    gaps: [],
    olderCursor: null,
    pageLoading: false,
    recovering: [],
    content: emptyContent(),
    loading: false,
    behind: false,
    loadingNewer: false,
    newerMessages: { kind: "idle" },
    paging: false,
    exhausted: false,
    continuity: "ready",
    syncState: "idle",
    view: "content",
  });
  const binding = factory({ revision: 0 });
  const state = currentStore.state;
  const subscribe = (listener: (value: TranscriptState) => void) =>
    binding.subscribe(() => listener(state));
  const recoveryReports = new Map<
    string,
    { generation: number; retire?: () => void }
  >();
  const syncRecoveryReports = (recovering: TranscriptState["recovering"]) => {
    if (!reportOperation || (!recovering.length && !recoveryReports.size)) {
      return;
    }
    // The native checkpoint belongs to a message; its state fans out by part.
    // A newer attempt supersedes stale parts of the prior generation.
    const episodes = new Map<
      string,
      { generation: number; unavailable: boolean }
    >();
    for (const part of recovering) {
      const current = episodes.get(part.messageID);
      const unavailable = part.state === "unavailable";
      if (!current || part.generation > current.generation) {
        episodes.set(part.messageID, {
          generation: part.generation,
          unavailable,
        });
      } else if (part.generation === current.generation && unavailable) {
        current.unavailable = true;
      }
    }
    for (const [messageID, report] of recoveryReports) {
      const current = episodes.get(messageID);
      if (current?.unavailable && current.generation === report.generation) {
        continue;
      }
      recoveryReports.delete(messageID);
      report.retire?.();
    }
    for (const [messageID, current] of episodes) {
      if (!current.unavailable || recoveryReports.has(messageID)) continue;
      const retire = reportOperation(operationFailure(
        new RequestFailure({
          code: "messages.recovery-unavailable",
          retry: "new-intent",
          diagnosticID: randomID(),
        }),
        {
          severity: "recovery",
          facts: {
            actionLabel: "Refreshing response",
            target,
            reason: "OTK could not reload the latest response content.",
          },
        },
      ));
      recoveryReports.set(messageID, {
        generation: current.generation,
        retire: retire || undefined,
      });
    }
  };
  const workKey = entities && entityKey("session", target.sessionID);
  const syncWork = () =>
    projection.busy(
      !!workKey && !!entities && sessionRunning(entities, workKey),
    );
  let updating = false;
  const setState = (change: (draft: TranscriptState) => void) => {
    // Applying a page's attention events can synchronously notify this owner.
    // Only the outer transaction publishes the projection.
    if (updating) return;
    updating = true;
    try {
      currentStore.update(change);
    } finally {
      updating = false;
    }
    syncWork();
    state.messageIDs = projection.state.messageIDs;
    state.messagesByID = projection.state.messagesByID;
    state.replyIDs = projection.state.replyIDs;
    state.repliesByID = projection.state.repliesByID;
    state.queuedIDs = projection.state.queuedIDs;
    state.queuedInboxIDs = projection.state.queuedInboxIDs;
    state.records = projection.state.records;
    state.turnPathCollapse = projection.state.turnPathCollapse;
    state.appendRevision = projection.state.appendRevision;
    sources.sync();
    toolDetails.sync();
    const previousRecovery = state.recovering;
    state.recovering = state.content.recovering ?? [];
    state.presence = state.messageIDs.length || (creation && creationHasMessage)
      ? "messages"
      : state.view !== "deleted" && state.continuity !== "missing" &&
          !state.error && !state.content.error &&
          !state.info?.notices?.length &&
          (creation || hasBaseline)
      ? "empty"
      : "unknown";
    state.olderCursor = acquired.next ?? null;
    state.exhausted = state.view === "deleted" || acquired.next === null;
    state.pageLoading = state.paging || state.loading;
    state.retainedPreview = fetching && boundaryRead?.retainedPreview &&
        !boundaryRead.signal.aborted
      ? true
      : undefined;
    state.session = state.info;
    state.revision++;
    if (state.recovering !== previousRecovery) {
      syncRecoveryReports(state.recovering);
    }
    binding.update((draft) => {
      draft.revision = state.revision;
    });
  };
  let selected: Selection | undefined, generation = 0, load = 0;
  let opened = false;
  let cachePrincipal = cache?.principal;
  let view: "content" | "deleted" = "content";
  let subscribed = false;
  let buffer: ClockedContent[] = [], bufferBytes = 0, fetching = false;
  let readAdmitted = false;
  let clock: ContentClock | undefined;
  // Keep the last accepted clock even when live admission drops its clock.
  let lastClock: ContentClock | undefined;
  let serverHead: TranscriptServerHead | undefined;
  let replacedEpoch: string | undefined;
  const seenEpochs = new Set<string>();
  let epochsBeforeHead = new Set<string>();
  let headSeq = 0;
  let headVersion = 0;
  let newerRetryCapped = false;
  let resumeTimer: EnvironmentTimer | undefined;
  const hasMessage = (id: string) => !!projection.state.messagesByID[id];
  const retryNewer = () => owner.refetch();
  /** Single state transition owner for newer-message synchronization. */
  function applyNewerMessages(
    draft: TranscriptState,
    next: NewerMessagesState,
  ): void {
    draft.newerMessages = next;
    draft.loadingNewer = next.kind === "loading";
  }
  function clearResumeTimer(): void {
    environment.clearTimeout(resumeTimer);
    resumeTimer = undefined;
  }
  function armResumeTimer(): void {
    clearResumeTimer();
    if (!resuming || !selected || state.temperature === "cold") return;
    const id = generation;
    resumeTimer = environment.setTimeout(() => {
      resumeTimer = undefined;
      if (!resuming || !selected || id !== generation) return;
      resuming = false;
      connection(selected.sidecarId).retireTranscriptResume?.(
        selected.sessionID,
      );
      resumeMiss();
      onResumeRetired?.();
    }, TRANSCRIPT_READ_DEADLINE_MS);
  }
  function policyWaitReason(): NewerMessagesWaitReason {
    return selected && !connection(selected.sidecarId).connected
      ? "connection"
      : "policy";
  }
  const hasNewestActivity = () => !!(fetching || newestRead || scheduledWake);

  function sameNewerMessages(
    a: NewerMessagesState,
    b: NewerMessagesState,
  ): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === "waiting" && b.kind === "waiting") {
      return a.reason === b.reason && a.attempt === b.attempt;
    }
    if (a.kind === "failed" && b.kind === "failed") {
      return a.failure === b.failure;
    }
    return true;
  }

  function syncResuming(): boolean {
    if (!resuming) return false;
    const active = isTranscriptResumingActive(
      resuming,
      selected
        ? connection(selected.sidecarId).resumingTranscript?.(
          selected.sessionID,
        )
        : false,
    );
    if (!active) {
      resuming = false;
      clearResumeTimer();
    }
    return resuming;
  }

  function reconcileSettledNewer(): void {
    if (hasNewestActivity()) return;
    const refusal = selected ? verdicts?.refused(selected) : undefined;
    const deleted =
      !!(selected && entry(selected.sidecarId, selected.sessionID)?.deleted);
    const decision = reconcileSettledNewerMessages({
      current: state.newerMessages,
      behind: state.behind,
      temperature: state.temperature,
      selected: !!selected,
      refused: refusal !== undefined,
      deleted,
      resuming: syncResuming(),
      hasPolicy: !!policy(),
      policyWaitReason: policyWaitReason(),
      retryScheduled: retry !== undefined,
      retryAttempt,
      retryCapped: newerRetryCapped,
      hasPageError: hasNewestPageError(),
      retry: retryNewer,
    });
    if (decision.kind === "clear-behind") {
      serverHead = undefined;
      newerRetryCapped = false;
      setState((draft) => {
        draft.serverHead = undefined;
        draft.behind = false;
        applyNewerMessages(draft, { kind: "idle" });
        if (refusal !== undefined) {
          draft.loading = false;
          draft.continuity = "missing";
          draft.load = undefined;
          draft.pageError = draft.error = refusal;
        }
      });
      return;
    }
    if (decision.kind === "recover") {
      schedule(recoverNewest, false);
      return;
    }
    if (
      decision.state.kind === "waiting" && decision.state.reason === "resume" &&
      resumeTimer === undefined
    ) armResumeTimer();
    if (!sameNewerMessages(state.newerMessages, decision.state)) {
      setState((draft) => applyNewerMessages(draft, decision.state));
    }
  }
  // Earlier reads can overlap live changes, including removals of bodies yet
  // to be acquired. Keep only bounded clocked identity evidence, not bodies.
  const mutations = new Map<
    string,
    { seq: number; removed: boolean; bytes: number }
  >();
  let mutationEpoch: string | undefined, mutationBytes = 0, mutationFloor = 0;
  const resetMutations = (epoch?: string) => {
    mutations.clear();
    mutationEpoch = epoch;
    mutationBytes = mutationFloor = 0;
  };
  const noteMutation = ({ clock, event }: ClockedContent) => {
    if (clock.epoch !== mutationEpoch) resetMutations(clock.epoch);
    const id = event.op === "message.upsert"
      ? event.message.id
      : "messageID" in event
      ? event.messageID
      : undefined;
    if (!id) return;
    const previous = mutations.get(id);
    if (previous && clock.seq <= previous.seq) return;
    if (previous) {
      mutations.delete(id);
      mutationBytes -= previous.bytes;
    }
    const bytes = new TextEncoder().encode(id).byteLength;
    mutations.set(id, {
      seq: clock.seq,
      removed: event.op === "message.remove" ||
        (event.op !== "message.upsert" && previous?.removed === true),
      bytes,
    });
    mutationBytes += bytes;
    const settings = policy()!;
    while (
      mutations.size > settings.replayops ||
      mutationBytes > settings.replaybytes
    ) {
      const [id, dropped] = mutations.entries().next().value!;
      mutations.delete(id);
      mutationBytes -= dropped.bytes;
      mutationFloor = Math.max(mutationFloor, dropped.seq);
    }
  };
  const newerMutation = (id: string, clock: ContentClock) => {
    const mutation = mutations.get(id);
    return mutationEpoch === clock.epoch && mutation && mutation.seq > clock.seq
      ? mutation
      : undefined;
  };
  let resuming = false;
  let missing = false, retry: EnvironmentTimer | undefined;
  let retryAttempt = 0;
  let pendingRecovery: (() => void) | undefined;
  let hasBaseline = false;
  // A painted snapshot whose position the server has not confirmed yet.
  let saved: CachedTranscript | undefined;
  // Cooling ended this page's subscription, and the server's log with it.
  let released = false;
  let cacheSaveTimer: EnvironmentTimer | undefined;
  // What was shown changed since the last save.
  let unsaved = false;
  const persistCachedWindow = () => {
    cancelCacheSave();
    if (
      !cache || cache.principal !== cachePrincipal || !hasBaseline ||
      view === "deleted" || !unsaved ||
      entry(target.sidecarId, target.sessionID)?.deleted
    ) return;
    const items = newestCommittedWindow(projection, MESSAGE_WINDOW_SIZE);
    if (!items.length) return;
    unsaved = false;
    void cache.saveTranscript(
      target.sessionID,
      items,
      transcriptFacts({
        items,
        info: state.info,
        content: state.content,
        questionTurns: state.questionTurns,
        latestPrompt: state.latestPrompt,
        position: resumePosition(),
        window: acquired.window(MESSAGE_WINDOW_SIZE),
        boundary: projection.boundary,
        digest: bodies.digest,
      }),
    );
  };
  function cancelCacheSave(): void {
    environment.clearTimeout(cacheSaveTimer);
    cacheSaveTimer = undefined;
  }
  const isCommittedMessage = (messageID: string): boolean =>
    projection.materialized(messageID) && projection.committed(messageID);
  const scheduleCacheSave = (event: ContentOp) => {
    if (!cache?.principal || !hasBaseline || view === "deleted") return;
    if (!shouldScheduleCacheSave(event, unsaved, isCommittedMessage)) return;
    saveSoon();
  };
  function saveSoon(): void {
    const principal = cache?.principal;
    cancelCacheSave();
    cacheSaveTimer = environment.setTimeout(() => {
      cacheSaveTimer = undefined;
      if (cache?.principal === principal) persistCachedWindow();
    }, 500);
  }
  // A raw head restores the boundary; replay can restore content, not proof.
  let uninterruptedLive = false;
  // A create receipt proves emptiness until the first authoritative page.
  // It is not a metadata read, page or content clock.
  let creation = false;
  let creationHasMessage = false;
  let authority: TranscriptVersion | undefined;
  function readOwner(instanceID?: string): TranscriptOwnerKey {
    return {
      sessionID: target.sessionID,
      instanceID: instanceID ??
        entry(target.sidecarId, target.sessionID)?.owner,
    };
  }
  let nativeConnected = true;
  // Observation is a scheduling floor, not permission to paint. Each admitted
  // boundary captures its own witness and never rewrites it from later events.
  let observedWitness: TranscriptReadWitness | undefined;
  let scheduledWake: { request: number } | undefined;
  let ownerMismatchRetried = false;

  function witnessOwner(): TranscriptOwnerKey {
    const observed = observedWitness?.owner;
    if (observed?.instanceID !== undefined) return observed;
    return readOwner(state.info?.owner);
  }

  function witnessVersionOrder(
    value: TranscriptReadWitness,
    previous: TranscriptReadWitness,
  ): number | undefined {
    return compareOwnedTranscriptVersion(
      value.owner,
      value.version,
      previous.owner,
      previous.version,
    );
  }

  function witnessAdvanced(
    value: TranscriptReadWitness,
    previous?: TranscriptReadWitness,
  ): boolean {
    if (!previous) return true;
    const order = witnessVersionOrder(value, previous);
    return order === undefined || order > 0 || order === 0 && !!value.clock &&
        !!previous.clock && (value.clock.epoch !== previous.clock.epoch ||
          value.clock.seq > previous.clock.seq);
  }

  function readWitness(): TranscriptReadWitness | undefined {
    const accepted = authority && lastClock && {
      owner: readOwner(state.info?.owner),
      version: authority,
      clock: lastClock,
    };
    const observed = observedWitness;
    if (!observed) return accepted;
    if (!accepted || witnessVersionOrder(accepted, observed) === undefined) {
      return observed;
    }
    if (
      !observed.clock || observed.clock.epoch === accepted.clock.epoch &&
        observed.clock.seq < accepted.clock.seq
    ) {
      return { ...observed, clock: accepted.clock };
    }
    return observed;
  }

  function observeWitness(value: TranscriptReadWitness): boolean {
    const known = readWitness();
    const previous = observedWitness && known;
    const order = previous && witnessVersionOrder(value, previous);
    const next = !value.clock && known &&
        witnessVersionOrder(value, known) !== undefined
      ? { ...value, clock: known.clock }
      : value;
    if (
      !witnessAdvanced(next, previous) &&
      !(order === 0 && next.clock && !previous?.clock)
    ) return false;
    observedWitness = next;
    return true;
  }

  /** Discard only the replaced acquisition. The accepted projection stays visible. */
  function reconcileSuperseded(
    result: TranscriptSuperseded,
    consumed: TranscriptReadWitness | undefined,
    after?: () => Promise<void>,
  ): void {
    // A superseded read may settle without admitting a successor.
    if (!fetching && state.retainedPreview) setState(() => {});
    const key = transcriptInvalidationOwner({
      ...result.owner,
      version: result.version,
    }, witnessOwner());
    if (key) observeWitness({ ...result, owner: key });
    const advanced = !!(observedWitness &&
      witnessAdvanced(observedWitness, consumed));
    const accepted = hasBaseline && authority && lastClock
      ? {
        owner: readOwner(state.info?.owner),
        version: authority,
        clock: lastClock,
      }
      : undefined;
    const needsRecovery = (hasBaseline || state.messageIDs.length > 0) && (
      clock === undefined ||
      state.behind ||
      !!(accepted && observedWitness &&
        witnessAdvanced(observedWitness, accepted))
    );
    const resolution = decideSupersededReadResolution({
      witnessAdvanced: advanced,
      loading: state.loading,
      loadingNewer: isNewerReadInProgress(state.newerMessages),
      hasContentOrBaseline: hasBaseline || state.messageIDs.length > 0,
      needsRecovery,
    });
    if (resolution.kind === "noop") return;
    if (resolution.kind === "schedule-recovery") {
      deferContinuityRecovery();
      return;
    }
    if (resolution.kind === "clear-loading-retained") {
      setState((draft) => {
        draft.loading = false;
        applyNewerMessages(draft, { kind: "idle" });
        draft.continuity = "ready";
      });
      return;
    }
    if (resolution.kind === "clear-loading-missing") {
      missing = true;
      setState((draft) => {
        draft.loading = false;
        applyNewerMessages(draft, { kind: "idle" });
        draft.continuity = "missing";
        draft.load = undefined;
      });
      return;
    }
    const request = load;
    if (scheduledWake?.request === request) return;
    const wake = scheduledWake = { request };
    const lifetime = generation;
    queueMicrotask(() => {
      if (scheduledWake !== wake) return;
      scheduledWake = undefined;
      if (
        !current(lifetime, request) || !selected || fetching ||
        !observedWitness || !witnessAdvanced(observedWitness, consumed)
      ) {
        reconcileSettledNewer();
        return;
      }
      void reacquireNewest("resync").then(() => {
        if (
          lifetime === generation && !fetching && !missing && !scheduledWake
        ) return after?.();
      });
    });
  }
  let attentionReads: {
    events: Map<string, ContentOp>;
    bytes: number;
    count: number;
  } | undefined;
  let controller: AbortController | undefined;
  let newestRead: Promise<void> | undefined;
  type PagingOperation = PagingOperationLike & {
    work: Promise<void>;
    stepAbort?: AbortController;
  };
  let pagingOp: PagingOperation | undefined;
  let pendingOlderRetry: (() => Promise<void>) | undefined;
  let olderRetryAction: (() => Promise<void>) | undefined;
  const deferPagingForNewest = () => {
    if (!pagingOp) return;
    pagingOp.waitingForNewest = true;
    pagingOp.stepAbort?.abort();
    pagingOp.stepAbort = undefined;
  };
  const retirePaging = (clearDeferred = true) => {
    if (clearDeferred) {
      pendingOlderRetry = undefined;
      olderRetryAction = undefined;
    }
    if (!pagingOp) return;
    const stale = pagingOp;
    pagingOp = undefined;
    stale.waitingForNewest = false;
    stale.stepAbort?.abort();
    stale.stepAbort = undefined;
    stale.abort.abort();
  };
  type AttentionKind = "permission" | "question";
  type AttentionProof = {
    abort: AbortController;
    owner?: string;
    supported: boolean;
    pending: boolean;
    retry: boolean;
  };
  const attentionProofs = new Map<AttentionKind, AttentionProof>();
  const retireAttention = () => {
    for (const proof of attentionProofs.values()) proof.abort.abort();
    attentionProofs.clear();
    attentionReads = undefined;
  };
  let range: TranscriptRange | undefined;
  let readingRange: TranscriptRange | undefined;
  let readingEdge: TranscriptEdge | undefined;
  const visited = new Set<string>(), pins = new Map<string, number>();
  const pinMessages = (keys: readonly string[]) => {
    for (const key of keys) pins.set(key, (pins.get(key) ?? 0) + 1);
    let live = true;
    return () => {
      if (!live) return false;
      live = false;
      for (const key of keys) {
        const count = (pins.get(key) ?? 1) - 1;
        if (count) pins.set(key, count);
        else pins.delete(key);
      }
      return true;
    };
  };
  let repairingHead: Promise<void> | undefined;
  let reconciling: Promise<void> | undefined;
  let automatic = false;
  let bridging: {
    key: string;
    failure?: FailureValue;
    retry?(): Promise<void>;
  } | undefined;
  const publishGaps = (draft: TranscriptState) => {
    const gaps = acquired.gaps();
    if (
      gaps.length !== draft.gaps.length ||
      gaps.some((gap, i) =>
        gap.key !== draft.gaps[i].key || gap.newer !== draft.gaps[i].newer ||
        gap.older !== draft.gaps[i].older
      )
    ) projection.gaps(gaps);
    draft.gaps = gaps.map((gap) => {
      if (gap.key !== bridging?.key) return { ...gap, state: "idle" };
      return bridging.failure
        ? {
          ...gap,
          state: "failed",
          failure: bridging.failure,
          retry: bridging.retry,
        }
        : { ...gap, state: "loading" };
    });
  };
  let toolGeneration = 0;
  let selectedForTools = false;
  // IDs only: the selected transcript remains the sole owner of part data.
  const completed = new Set<string>(), liveCompleted = new Set<string>();
  const toolListeners = new Set<{
    generation: number;
    delivered: Set<string>;
    listener: (part: ToolPart) => void;
  }>();
  const deliverTool = (part: ToolPart) => {
    for (const observer of toolListeners) {
      if (
        !selectedForTools ||
        observer.generation !== toolGeneration ||
        observer.delivered.has(part.id)
      ) continue;
      observer.delivered.add(part.id);
      observer.listener(part);
    }
  };
  const notePart = (part: Part, live: boolean) => {
    if (
      part.kind !== "tool" || part.call.status !== "completed" ||
      completed.has(part.id)
    ) return;
    completed.add(part.id);
    if (live && selectedForTools) {
      liveCompleted.add(part.id);
      deliverTool(part);
    }
  };
  const baseline = (messages: Message[]) => {
    for (const message of messages) {
      for (const part of message.parts) notePart(part, false);
    }
  };
  const current = (id: number, request: number) =>
    id === generation && request === load;
  function cancelReadRetry(): void {
    environment.clearTimeout(retry);
    retry = undefined;
    pendingRecovery = undefined;
  }
  function resetReadRetry(): void {
    cancelReadRetry();
    retryAttempt = 0;
    newerRetryCapped = false;
  }
  const hasNewestPageError = () =>
    state.pageError !== undefined && state.retryOlderPage === undefined;
  function readRecovered(): void {
    if (shouldResetReadRetry({ missing, behind: state.behind })) {
      resetReadRetry();
      if (state.retryOlderPage !== undefined && state.pageError === undefined) {
        olderRetryAction = undefined;
        setState((draft) => {
          draft.retryOlderPage = undefined;
        });
      }
    }
    retireReadNotice();
    retireDirectoryNotice();
  }
  function recoverNewest(): void {
    void reacquireNewest("recovery");
  }
  function schedule(
    recover = recoverNewest,
    immediate = false,
    failure?: FailureValue,
  ): void {
    if (
      !selected || state.temperature === "cold" ||
      verdicts?.refused(selected) !== undefined
    ) {
      reconcileSettledNewer();
      return;
    }
    if (retry !== undefined && !immediate) {
      reconcileSettledNewer();
      return;
    }
    const settings = policy();
    if (!settings) {
      if (state.behind) {
        const reason = policyWaitReason();
        setState((draft) => {
          applyNewerMessages(draft, { kind: "waiting", reason });
        });
      }
      return;
    }
    cancelReadRetry();
    if (immediate) {
      retryAttempt = 0;
      newerRetryCapped = false;
      recover();
      return;
    }
    const attempt = retryAttempt++;
    const delay = transcriptRetryDelayMs(attempt, settings.retryms);
    const capped = isTranscriptRetryDelayCapped(attempt, settings.retryms);
    pendingRecovery = recover;
    const id = generation;
    retry = environment.setTimeout(
      () => {
        cancelReadRetry();
        if (selected && id === generation) recover();
      },
      delay,
    );
    if (state.behind || newerRetryCapped) {
      if (capped) newerRetryCapped = true;
      const next: NewerMessagesState = newerRetryCapped
        ? {
          kind: "failed",
          failure: failure ??
            (state.newerMessages.kind === "failed"
              ? state.newerMessages.failure
              : undefined),
          retry: retryNewer,
        }
        : { kind: "waiting", reason: "retry", attempt: attempt + 1 };
      setState((draft) => {
        applyNewerMessages(draft, next);
      });
    }
  }
  /** Leave accepted content visible while marking continuity missing and arming
   * non-failure recovery so a stale populated transcript cannot freeze. */
  function deferContinuityRecovery(): void {
    missing = true;
    setState((draft) => {
      draft.loading = false;
      draft.continuity = "missing";
      draft.load = undefined;
      if (!draft.behind && !newerRetryCapped) {
        applyNewerMessages(draft, { kind: "idle" });
      }
    });
    schedule();
    reconcileSettledNewer();
  }
  function failNewest(error: unknown, label: string, automatic = false): void {
    const disposition = handleReadFailure(error, label, automatic);
    const refused = disposition === "terminal-missing";
    const transient = disposition === "transient-silent" &&
      isTransientTranscriptReadFailure(error);
    const failure = failureValue(error);
    buffer = [];
    bufferBytes = 0;
    fetching = false;
    readAdmitted = false;
    missing = true;
    controller?.abort();
    setState((draft) => {
      draft.loading = transient && !hasBaseline && !draft.messageIDs.length;
      if (!isPagingWaitingForNewest(pagingOp)) draft.paging = false;
      draft.continuity = "missing";
      draft.load = undefined;
      if (!transient) {
        if (!refused && olderRetryAction) {
          pendingOlderRetry = olderRetryAction;
        }
        olderRetryAction = undefined;
        draft.retryOlderPage = undefined;
        draft.pageError = draft.error = failure;
      } else if (!draft.retryOlderPage) {
        draft.pageError = draft.error = undefined;
      }
      if (refused) {
        serverHead = undefined;
        draft.serverHead = undefined;
        draft.behind = false;
        newerRetryCapped = false;
        applyNewerMessages(draft, { kind: "idle" });
      } else if (!transient) {
        if (draft.behind || draft.newerMessages.kind !== "idle") {
          applyNewerMessages(draft, {
            kind: "failed",
            failure,
            retry: retryNewer,
          });
        } else {
          applyNewerMessages(draft, { kind: "idle" });
        }
      } else if (!draft.behind) {
        applyNewerMessages(draft, { kind: "idle" });
      }
    });
    if (transient) schedule(recoverNewest, false, failure);
  }
  const invalidate = () => {
    // A new stream boundary replaces the previous recovery, including its delay.
    resetReadRetry();
    uninterruptedLive = false;
    sources.invalidate();
    toolDetails.invalidate();
    creation = false;
    missing = true;
    buffer = [];
    bufferBytes = 0;
    load++;
    controller?.abort();
    retirePaging();
    newestRead = undefined;
    scheduledWake = undefined;
    boundaryRead = undefined;
    fetching = false;
    readAdmitted = false;
    bridging = undefined;
    retireAttention();
    setState((draft) => {
      draft.loading = false;
      if (!draft.behind) applyNewerMessages(draft, { kind: "idle" });
      draft.paging = false;
      draft.continuity = "missing";
      draft.load = undefined;
      publishGaps(draft);
    });
    schedule();
    reconcileSettledNewer();
  };
  const accept = (frame: ClockedContent): boolean => {
    const next = advanceContiguousClock(clock, frame.clock);
    if (next) clock = next;
    return next !== undefined;
  };
  const refreshAttention = (
    cause: "refresh" | "bootstrap" = "refresh",
    only?: AttentionKind,
  ): void => {
    if (!selected || state.temperature !== "screen") return;
    const target = selected,
      id = generation,
      sidecar = connection(target.sidecarId);
    const optional = async (kind: AttentionKind) => {
      const owner = requestEntry(target.sessionID)?.owner;
      const supported = sidecar.supports(
        kind === "permission" ? "permissions" : "questions",
        owner,
      );
      const previous = attentionProofs.get(kind);
      if (
        cause === "bootstrap" && previous && previous.owner === owner &&
        previous.supported === supported
      ) {
        // Let the admitted read settle. A failed read still owes the recovery
        // that this bootstrap edge would have started.
        if (previous.pending) previous.retry = true;
        return;
      }
      previous?.abort.abort();
      const abort = new AbortController();
      const proof: AttentionProof = {
        abort,
        owner,
        supported,
        pending: true,
        retry: false,
      };
      attentionProofs.set(kind, proof);
      const valid = () =>
        id === generation && !abort.signal.aborted &&
        state.temperature === "screen";
      const attention = kind === "question"
        ? attentionReads = {
          events: new Map<string, ContentOp>(),
          bytes: 0,
          count: 0,
        }
        : undefined;
      let succeeded = false;
      try {
        if (kind === "permission") {
          await sidecar.readPermissions(
            target.sessionID,
            requestEntry,
            abort.signal,
          );
        } else if (attention) {
          const questions = supported
            ? await sidecar.rpc.call("question.list", {
              sessionID: target.sessionID,
            }, abort.signal)
            : [];
          if (!valid()) return;
          setState((draft) => {
            requests.replace(
              "question",
              questions,
              target.sessionID,
              requestEntry,
              [...attention.events.values()],
            );
            let content = attach(contentMetadata(draft.content));
            for (const op of attention.events.values()) {
              if (op.op === "question.upsert" || op.op === "question.remove") {
                content = apply(content, op);
              }
            }
            draft.content = content;
          });
        }
        // Inventory RPCs themselves fence successful reads to a ready native
        // generation. Native loss and welcome retire the local proof below.
        succeeded = sidecar.connected;
      } catch (error) {
        if (valid() && !isCancellation(error)) {
          setState((draft) => {
            draft.error = failureValue(error);
          });
        }
      } finally {
        if (attention && attentionReads === attention) {
          attentionReads = undefined;
        }
        if (attentionProofs.get(kind) === proof) {
          if (succeeded) proof.pending = false;
          else {
            attentionProofs.delete(kind);
            if (proof.retry && valid()) refreshAttention("bootstrap", kind);
          }
        }
      }
    };
    if (!only || only === "permission") void optional("permission");
    if (!only || only === "question") void optional("question");
  };
  const reconcileNewest = (
    page: Omit<MessagePage, "older"> & Pick<AcquiredWindow, "older">,
    replay: readonly ClockedContent[],
    cause: NewestCause,
    clearLoad = false,
    headAtStart?: TranscriptServerHead,
    readSentAfterHead = true,
  ) => {
    const { items, session: info } = page;
    const live = [...buffer, ...page.catchup].flatMap(({ clock, event }) =>
      clock.epoch === page.clock.epoch &&
        (lastClock?.epoch !== clock.epoch || clock.seq > lastClock.seq) &&
        event.op === "message.upsert"
        ? [event.message.id]
        : []
    );
    const insertion = projection.insertion("live-commit", live);
    const same = authority !== undefined &&
      compareTranscriptVersion(page.version, authority) === 0 &&
      lastClock?.epoch === page.clock.epoch &&
      // Same epoch/version alone does not prove that an unseen interval
      // contains no edits to acquired history.
      page.from.seq <= lastClock.seq;
    const held = projection.messages().filter((message) =>
      projection.committed(message.id)
    );
    const pageIDs = new Set(items.map((message) => message.id));
    const recovering = state.recovering.filter((value) =>
      !pageIDs.has(value.messageID)
    );
    const priorOwner = state.info?.owner;
    const nextClock = replay.at(-1)?.clock ?? page.clock;
    clock = lastClock = nextClock;
    replacedEpoch = undefined;
    if (clock.epoch !== mutationEpoch) resetMutations(clock.epoch);
    for (const frame of [...page.catchup, ...replay]) noteMutation(frame);
    authority = page.version;
    observedWitness = {
      owner: readOwner(page.session.owner),
      version: authority,
      clock,
    };
    ownerMismatchRetried = false;
    baseline(items);
    buffer = [];
    bufferBytes = 0;
    fetching = false;
    readAdmitted = false;
    hasBaseline = true;
    saved = undefined;
    unsaved = true;
    // A saved window restores content; only a fresh head proves live overlap.
    uninterruptedLive = cause !== "resume";
    creation = false;
    let newerOutcome: ReconciledNewerOutcome | undefined;
    setState((draft) => {
      const { deleted } = acquired.head(page, held, {
        same,
        queue: listsQueue(info),
      });
      projection.reconcile(items, page);
      noteBodies(items, page.bodies);
      let content: ContentState = attach({
        ...contentMetadata(draft.content),
        revert: info.revert || null,
        revertCommitted: info.revertCommitted ?? draft.content.revertCommitted,
        error: info.error,
        errorState: info.errorState,
        recovering: [...recovering, ...page.recovering],
        selection: info.selection,
      });
      for (const messageID of deleted) {
        content = apply(content, { op: "message.remove", messageID });
      }
      let latestPrompt = page.prompt;
      for (const { event } of [...page.catchup, ...replay]) {
        content = apply(content, event);
        if (event.op === "session.selection" && latestPrompt) {
          latestPrompt = mergePromptSelection(latestPrompt, event.selection);
        }
        if (event.op === "message.upsert") {
          latestPrompt = promptAfter(
            latestPrompt,
            event.message,
            (id) => projection.state.messagesByID[id],
          );
        }
      }
      projection.helpers(helper);
      projection.boundaries(
        Object.values(page.turns).map((turn) => turn.boundary),
      );
      draft.questionTurns = mergeQuestionTurns(draft.questionTurns, page);
      draft.insertion = insertion(draft.revision + 1) ?? draft.insertion;
      publishGaps(draft);
      draft.info = info;
      draft.clock = nextClock;
      if (cause !== "resume") {
        newerOutcome = reconcileNewerPage({
          serverHead,
          headAtStart,
          nextClock,
          epochsBeforeHead,
          priorOwner,
          nextOwner: info.owner,
          readSentAfterHead,
          hasMessage,
        });
        serverHead = newerOutcome.serverHead;
        draft.serverHead = serverHead;
        draft.behind = newerOutcome.behind;
        if (newerOutcome.kind === "up-to-date") {
          newerRetryCapped = false;
          applyNewerMessages(draft, { kind: "idle" });
        } else if (draft.temperature !== "screen") {
          applyNewerMessages(draft, { kind: "idle" });
        } else if (
          newerOutcome.kind === "read-again" || cause === "prefetch"
        ) {
          applyNewerMessages(draft, { kind: "waiting", reason: "lane" });
        } else if (!newerRetryCapped) {
          // schedule() immediately below transitions to waiting("retry") or failed.
          applyNewerMessages(draft, { kind: "idle" });
        }
      } else {
        applyNewerMessages(draft, { kind: "idle" });
      }
      draft.version = authority;
      draft.latestPrompt = latestPrompt;
      draft.content = content;
      draft.loading = false;
      draft.continuity = "ready";
      draft.syncState = "live";
      if (cause !== "resume") {
        draft.headRevision = (draft.headRevision ?? 0) + 1;
      }
      if (clearLoad) draft.load = undefined;
    });
    seenEpochs.add(nextClock.epoch);
    // A resumed window is saved once its missed changes have applied.
    if (cause !== "resume") persistCachedWindow();
    reportSessionMetadata(info);
    // If still behind after a complete newest page while on screen, either
    // immediately follow up (newer mid-flight head or promoted prefetch) or
    // retry with existing backoff (at its cap, state turns into failed + Retry).
    if (
      cause !== "resume" &&
      newerOutcome && newerOutcome.kind !== "up-to-date" &&
      state.temperature === "screen" && !fetching && !missing
    ) {
      if (
        newerOutcome.kind === "read-again" ||
        shouldFollowUpCatchup({
          behind: state.behind,
          temperature: state.temperature,
          fetching,
          missing,
          cause,
          serverHead,
          headAtStart,
        })
      ) {
        const request = load;
        const deferred = Promise.withResolvers<void>();
        const pending = newestRead = deferred.promise;
        queueMicrotask(() => {
          const finish = () => {
            if (newestRead === pending) newestRead = undefined;
            deferred.resolve();
          };
          if (
            request === load && state.behind &&
            state.temperature === "screen" && !fetching && !missing &&
            !syncResuming()
          ) {
            if (newestRead === pending) newestRead = undefined;
            void reacquireNewest("catchup").finally(() => {
              finish();
              reconcileSettledNewer();
            });
          } else {
            finish();
            reconcileSettledNewer();
          }
        });
      } else {
        schedule(recoverNewest, false);
      }
    } else if (
      // Head repair's caller will run the batch. Otherwise only an on-screen
      // transcript bridges automatically, after newest waiters can settle.
      cause !== "head-repair" && state.gaps.length &&
      state.temperature === "screen"
    ) {
      const request = load;
      queueMicrotask(() => {
        if (request === load && state.temperature === "screen") {
          void owner.bridge(state.gaps[0]?.key);
        }
      });
    }
  };
  const reacquireNewest = async (
    cause: NewestCause,
    retryRecovery = false,
  ) => {
    if (!selected) {
      reconcileSettledNewer();
      return;
    }
    if (!policy()) {
      reconcileSettledNewer();
      return;
    }
    cancelReadRetry();
    if (entry(selected.sidecarId, selected.sessionID)?.deleted) {
      serverHead = undefined;
      newerRetryCapped = false;
      setState((draft) => {
        draft.serverHead = undefined;
        draft.behind = false;
        applyNewerMessages(draft, { kind: "idle" });
      });
      return;
    }
    const refusal = verdicts?.refused(selected);
    if (refusal !== undefined) {
      stopReading();
      serverHead = undefined;
      newerRetryCapped = false;
      setState((draft) => {
        draft.loading = false;
        draft.serverHead = undefined;
        draft.behind = false;
        applyNewerMessages(draft, { kind: "idle" });
        draft.continuity = "missing";
        draft.load = undefined;
        draft.pageError = draft.error = refusal;
      });
      return;
    }
    if (cause === "retry") {
      retryAttempt = 0;
      newerRetryCapped = false;
    }
    // This read replaces an unanswered resume; a late answer is ignored.
    clearResumeTimer();
    saved = undefined;
    resuming = false;
    const recovering = missing;
    const target = selected, id = generation, request = ++load;
    const progressGeneration = `${id}:${request}`;
    readLabel = "Loading messages";
    readStage("queued", progressGeneration);
    controller?.abort();
    if (!isPagingWaitingForNewest(pagingOp)) {
      if (pagingOp && shouldDeferPagingForNewest(cause)) {
        deferPagingForNewest();
      } else if (cause === "retry") {
        // User Retry recovers the head first; keep any deferred older load so
        // it runs automatically once the newest read succeeds.
        retirePaging(false);
        olderRetryAction = undefined;
        bridging = undefined;
      } else if (!shouldDeferPagingForNewest(cause)) {
        retirePaging();
        bridging = undefined;
      }
    }
    const abort = controller = new AbortController();
    const witnessAtStart = readWitness();
    let consumed: TranscriptReadWitness | undefined;
    let painted: TranscriptReadWitness | undefined;
    const replaced = (result: TranscriptSuperseded) => {
      if (!current(id, request)) return;
      fetching = false;
      readAdmitted = false;
      reconcileSuperseded(result, painted ?? consumed ?? witnessAtStart);
    };
    const hasCachedPreview = !hasBaseline && state.syncState === "cached" &&
      state.messageIDs.length > 0;
    const headAtStart = serverHead;
    let headAtSend: TranscriptServerHead | undefined;
    let headVersionAtSend: number | undefined;
    const keepPaintedCatchup = (cause === "catchup" || cause === "prefetch") &&
      hasBaseline && state.messageIDs.length > 0;
    const keepCappedFailed = cause === "recovery" && newerRetryCapped &&
      state.newerMessages.kind === "failed";
    const trackNewer = !keepCappedFailed &&
      (keepPaintedCatchup || state.behind);
    fetching = true;
    readAdmitted = false;
    buffer = [];
    bufferBytes = 0;
    missing = false;
    setState((draft) => {
      draft.loading = keepPaintedCatchup
        ? false
        : !(hasCachedPreview && !recovering);
      if (trackNewer) {
        applyNewerMessages(draft, { kind: "waiting", reason: "lane" });
      } else if (!keepCappedFailed && !draft.behind) {
        applyNewerMessages(draft, { kind: "idle" });
      }
      if (!isPagingWaitingForNewest(pagingOp)) draft.paging = false;
      draft.continuity = recovering
        ? "missing"
        : hasBaseline || hasCachedPreview
        ? "ready"
        : "loading";
      const keepOlderFailure = shouldDeferPagingForNewest(cause) &&
        draft.retryOlderPage !== undefined;
      if (!keepOlderFailure) {
        draft.error = undefined;
        draft.pageError = undefined;
        draft.retryOlderPage = undefined;
      }
      publishGaps(draft);
    });
    const newestSettled = Promise.withResolvers<void>();
    const tracked = newestRead = newestSettled.promise;
    const settleNewest = () => {
      if (newestRead === tracked) newestRead = undefined;
      newestSettled.resolve();
    };
    const run = (async () => {
      try {
        refreshAttention();
        const outcome = await readBoundary(
          undefined,
          abort.signal,
          retryRecovery,
          () => {
            readAdmitted = true;
            consumed = readWitness();
            headAtSend = serverHead;
            headVersionAtSend = headVersion;
            readStage("reading", progressGeneration);
            if (
              (trackNewer || (!keepCappedFailed && state.behind)) &&
              current(id, request)
            ) {
              setState((draft) => {
                applyNewerMessages(draft, { kind: "loading" });
              });
            }
          },
          replaced,
          (error) => failNewest(error, "Loading messages"),
        );
        if (!current(id, request)) return;
        if (outcome.kind === "superseded") {
          replaced(outcome);
          return;
        }
        if (outcome.kind === "failed") throw outcome.reason;
        const page = outcome.value;
        const messages = page.items;
        if (boundaryRead) {
          boundaryRead.deliver = undefined;
          boundaryRead.prompt = page.prompt?.id;
        }
        const acceptedCoverage = page.load ? coverage(page.load) : false;
        const clearLoad = !acceptedCoverage && !boundaryRead?.streamed;
        const witness = {
          owner: readOwner(page.session.owner),
          version: page.version,
        };
        const ownerMismatch = observedWitness?.owner.instanceID !== undefined &&
          witness.owner.instanceID !== undefined &&
          witness.owner.instanceID !== observedWitness.owner.instanceID;
        if (
          observedWitness &&
          (ownerMismatch ||
            (witnessVersionOrder(witness, observedWitness) ?? 0) < 0)
        ) {
          if (ownerMismatch) {
            if (!ownerMismatchRetried) {
              ownerMismatchRetried = true;
              fetching = false;
              readAdmitted = false;
              reconcileSuperseded(
                supersededTranscript(observedWitness),
                undefined,
              );
              return;
            }
            throw new Error(
              `Transcript page returned stale session owner ${witness.owner.instanceID}; expected ${observedWitness.owner.instanceID}`,
            );
          }
          replaced(supersededTranscript(observedWitness));
          return;
        }
        if (
          page.sessionID !== target.sessionID ||
          page.from.epoch !== page.clock.epoch || page.from.seq > page.clock.seq
        ) throw new Error("Invalid message baseline");
        let nextClock = page.clock;
        const replay: ClockedContent[] = [];
        const replayStart = boundaryRead?.replayStart ?? 0;
        for (const [at, frame] of buffer.entries()) {
          if (frame.clock.epoch !== page.clock.epoch) {
            // 2.155/D82 can readmit a session while retired subscription frames
            // are still in flight. The new read's marker fences those frames;
            // matching-epoch frames and everything after it still prove continuity.
            if (at < replayStart) continue;
            replaced(
              supersededTranscript({
                ...witness,
                clock: frame.clock,
              }),
            );
            return;
          }
          if (frame.clock.seq <= nextClock.seq) continue;
          if (frame.clock.seq !== nextClock.seq + 1) {
            replaced(
              supersededTranscript({
                ...witness,
                clock: frame.clock,
              }),
            );
            return;
          }
          nextClock = frame.clock;
          replay.push(frame);
        }
        // If bodies painted early, subsequent metadata retirement compares with
        // the body that actually painted, not the earlier admission baseline.
        painted = { ...witness, clock: nextClock };
        reconcileNewest(
          page,
          replay,
          cause,
          clearLoad,
          headAtSend ?? headAtStart,
          headVersionAtSend !== undefined
            ? headVersion === headVersionAtSend
            : serverHead === headAtStart,
        );
        queueMicrotask(reserve);
        deliveryDiagnostics.record({
          ...target,
          operation: "page",
          clock,
          state: "accepted",
        });
        connection(target.sidecarId).firstPage?.(target.sessionID)();
        if (!page.load || page.load.state === "complete") {
          readStage("ready", progressGeneration, messages.length);
        }
        if (boundaryRead) boundaryRead.painted = true;
        finishCoverage();
        if (!boundaryRead?.streamed || page.load?.state === "complete") {
          readRecovered();
        }
        if (!missing && !state.pageError && pendingOlderRetry && !pagingOp) {
          const resume = pendingOlderRetry;
          pendingOlderRetry = undefined;
          queueMicrotask(() => {
            if (
              generation === id && !missing && !state.pageError && !pagingOp
            ) {
              void resume();
            }
          });
        }
      } catch (error) {
        if (!current(id, request)) return;
        // A replaced read never reaches this lifetime's failure path.
        failNewest(error, "Loading messages");
      } finally {
        const wasCurrent = newestRead === tracked;
        settleNewest();
        if (wasCurrent && !hasNewestActivity()) reconcileSettledNewer();
      }
    })();
    return await run;
  };
  function resumePosition(): TranscriptPosition | undefined {
    if (fetching || missing) return;
    if (!hasBaseline) return saved?.resume?.position;
    return lastClock && authority
      ? { clock: lastClock, version: authority }
      : undefined;
  }
  const resumeMiss = () => {
    sources.invalidate();
    toolDetails.invalidate();
    if (
      shouldDeferBackgroundResumeMiss({
        temperature: state.temperature,
        hasBaseline,
        contentHead: connection(target.sidecarId).contentHead,
      })
    ) {
      if (!serverHead) {
        serverHead = { updatedAt: environment.now() };
        epochsBeforeHead = new Set(seenEpochs);
        headVersion = ++headSeq;
      }
      if (
        !state.behind || state.serverHead !== serverHead ||
        state.newerMessages.kind !== "idle"
      ) {
        setState((draft) => {
          draft.serverHead = serverHead;
          draft.behind = true;
          applyNewerMessages(draft, { kind: "idle" });
        });
      }
      return;
    }
    void reacquireNewest("resume-miss");
  };
  const applyLive = (
    draft: TranscriptState,
    event: ContentOp,
    uninterrupted: boolean,
  ) => {
    if (
      !opened && draft.temperature === "warm" &&
      event.op === "message.upsert" &&
      !projection.state.messagesByID[event.message.id] &&
      (acquired.known(event.message.id) ||
        (() => {
          const first = draft.content.messages.at(-MESSAGE_ADMISSION_WATERMARK);
          return first !== undefined &&
            compareMessages(event.message, first) < 0;
        })())
    ) return; // Old, parked identities do not resurrect their source.
    draft.content = apply(draft.content, event, uninterrupted);
    if (event.op === "session.selection") {
      if (draft.latestPrompt) {
        draft.latestPrompt = mergePromptSelection(
          draft.latestPrompt,
          event.selection,
        );
      }
      if (draft.info) {
        draft.info = {
          ...draft.info,
          selection: mergePromptSelection(
            draft.info.selection ?? {},
            event.selection,
          ),
        };
      }
    }
    if (event.op === "message.upsert") {
      draft.latestPrompt = promptAfter(
        draft.latestPrompt,
        event.message,
        (id) => projection.state.messagesByID[id],
      );
    }
    unsaved = true;
    scheduleCacheSave(event);
  };
  const resume = (delta: TranscriptDelta | undefined): boolean => {
    if (!continuesFrom(resumePosition(), delta)) return false;
    const headAtStart = serverHead;
    const priorOwner = state.info?.owner;
    const restored = !hasBaseline;
    if (restored) {
      const page = saved && savedBaselinePage(saved);
      if (!page) return false;
      reconcileNewest(page, [], "resume");
    }
    clock = lastClock = delta.clock;
    replacedEpoch = undefined;
    const applyReconciledHead = (draft: TranscriptState) => {
      draft.clock = delta.clock;
      const reconciledHead = reconcileNewerPage({
        serverHead,
        headAtStart,
        nextClock: delta.clock,
        epochsBeforeHead,
        priorOwner,
        nextOwner: state.info?.owner,
        readSentAfterHead: true,
        hasMessage,
      });
      serverHead = reconciledHead.serverHead;
      draft.serverHead = serverHead;
      draft.behind = reconciledHead.behind;
      if (!reconciledHead.behind) {
        newerRetryCapped = false;
        applyNewerMessages(draft, { kind: "idle" });
      } else if (draft.temperature === "screen") {
        applyNewerMessages(draft, { kind: "waiting", reason: "lane" });
      } else {
        applyNewerMessages(draft, { kind: "idle" });
      }
      draft.headRevision = (draft.headRevision ?? 0) + 1;
    };
    if (delta.events.length) {
      setState((draft) => {
        for (const frame of delta.events) {
          noteMutation(frame);
          const { event } = frame;
          if (event.op === "message.upsert") baseline([event.message]);
          if (event.op === "part.upsert") notePart(event.part, false);
          applyLive(draft, event, false);
        }
        publishGaps(draft);
        applyReconciledHead(draft);
      });
      if (
        delta.events.some(({ event }) =>
          event.op === "message.upsert" || event.op === "message.remove"
        )
      ) trim();
    } else {
      setState(applyReconciledHead);
    }
    seenEpochs.add(delta.clock.epoch);
    if (restored) {
      persistCachedWindow();
      queueMicrotask(reserve);
    } else if (
      delta.events.some(({ event }) =>
        shouldFlushCacheNow(event, isCommittedMessage)
      )
    ) {
      persistCachedWindow();
    }
    if (
      state.behind && state.temperature === "screen" && !fetching && !missing
    ) {
      const request = load;
      const deferred = Promise.withResolvers<void>();
      const pending = newestRead = deferred.promise;
      queueMicrotask(() => {
        const finish = () => {
          if (newestRead === pending) newestRead = undefined;
          deferred.resolve();
        };
        if (
          request === load && state.behind && state.temperature === "screen" &&
          !fetching && !missing && !syncResuming()
        ) {
          if (newestRead === pending) newestRead = undefined;
          void reacquireNewest("catchup").finally(() => {
            finish();
            reconcileSettledNewer();
          });
        } else {
          finish();
          reconcileSettledNewer();
        }
      });
    } else if (state.behind) {
      reconcileSettledNewer();
    }
    refreshAttention();
    connection(target.sidecarId).firstPage?.(target.sessionID)();
    return true;
  };
  /** Session facts paint with their messages, and clear with them. */
  function paintFacts(
    draft: TranscriptState,
    preview: TranscriptPreview | undefined,
  ): void {
    draft.info = preview?.info;
    draft.questionTurns = preview?.questionTurns;
    draft.latestPrompt = preview?.latestPrompt;
  }
  function paintBodies(preview: TranscriptPreview): void {
    noteBodies(preview.items, Object.entries(preview.digests ?? {}));
    projection.boundaries(preview.resume?.boundaries ?? []);
  }
  const open = (
    selection?: Selection,
    force = false,
  ) => {
    if (
      selection?.sidecarId === selected?.sidecarId &&
      selection?.sessionID === selected?.sessionID
    ) { if (!force) return; }
    cancelCacheSave();
    generation++;
    stopReading();
    load++;
    boundaryRead = undefined;
    retireAttention();
    selected = selection;
    cachePrincipal = cache?.principal;
    const deleted = selection &&
      entry(selection.sidecarId, selection.sessionID);
    const nextView = deleted?.deleted ? "deleted" : "content";
    view = nextView;
    completed.clear();
    liveCompleted.clear();
    buffer = [];
    bufferBytes = 0;
    clock = lastClock = undefined;
    serverHead = undefined;
    replacedEpoch = undefined;
    seenEpochs.clear();
    epochsBeforeHead = new Set();
    headVersion = 0;
    newerRetryCapped = false;
    clearResumeTimer();
    resetMutations();
    resuming = false;
    authority = undefined;
    observedWitness = scheduledWake = undefined;
    ownerMismatchRetried = false;
    acquired.clear();
    // Body acquisition can reset without retiring the tab's interaction scope.
    // Deletion and stop own retirement of disclosure choices and anchors.
    retirePaging();
    repairingHead = newestRead = undefined;
    bridging = undefined;
    missing = false;
    fetching = false;
    readAdmitted = false;
    hasBaseline = false;
    uninterruptedLive = false;
    const entryOf = selection && !deleted?.deleted &&
        verdicts?.refused(selection) === undefined
      ? cache?.transcript(selection.sessionID)
      : undefined;
    const preview: TranscriptPreview | undefined = entryOf ??
      (selection && !deleted?.deleted && !force &&
          verdicts?.refused(selection) === undefined &&
          state.syncState === "cached"
        ? {
          items: newestCommittedWindow(projection, MESSAGE_WINDOW_SIZE),
          info: state.info,
          questionTurns: state.questionTurns,
          latestPrompt: state.latestPrompt,
        }
        : undefined);
    const paintCached = !!preview?.items.length;
    saved = paintCached && !released && entryOf && savedBaselinePage(entryOf)
      ? entryOf
      : undefined;
    released = !selection;
    setState((draft) => {
      draft.selection = selection;
      draft.catalogReady = true;
      draft.view = nextView;
      draft.deleted = deleted?.deleted ? deleted : undefined;
      if (!selection || force || deleted?.deleted) creation = false;
      draft.load = undefined;
      draft.clock = undefined;
      draft.serverHead = undefined;
      draft.behind = false;
      applyNewerMessages(draft, { kind: "idle" });
      draft.version = undefined;
      paintFacts(draft, paintCached ? preview : undefined);
      // Window lifetime changes do not turn projected local sends into native
      // input. Replace only the native window; pending entries survive it.
      projection.reset(paintCached ? preview!.items : []);
      if (paintCached) {
        acquired.preview(preview!.items, []);
        paintBodies(preview!);
      }
      publishGaps(draft);
      draft.content = attach(emptyContent());
      draft.loading = !!selection && !paintCached;
      draft.continuity = selection
        ? (paintCached ? "ready" : "loading")
        : "ready";
      draft.syncState = paintCached ? "cached" : "idle";
      draft.paging = false;
      draft.error = undefined;
      if (deleted?.deleted) {
        draft.info = {
          id: deleted.id,
          directory: deleted.directory,
          title: deleted.title,
          projectID: deleted.projectID,
          parentID: deleted.parentID,
          archived: deleted.archived,
          time: { created: deleted.timeCreated, updated: deleted.timeUpdated },
        };
        draft.loading = false;
        draft.continuity = "ready";
        draft.syncState = "live";
      }
    });
    if (selection && !deleted?.deleted) {
      // A session the Directory refused is shown failed without a read.
      if (verdicts?.refused(selection) !== undefined) {
        void reacquireNewest("open");
        return;
      }
      if (!paintCached && cache) {
        const openGeneration = generation;
        void cache.loadTranscript(selection.sessionID).then((loaded) => {
          if (
            generation === openGeneration && !hasBaseline &&
            state.syncState === "idle" && view !== "deleted" &&
            loaded?.items.length
          ) {
            owner.seedCachedPreview?.(loaded);
          }
        });
      }
      connection(selection.sidecarId).subscribe(
        selection.sessionID,
        true,
        resumePosition,
      );
      subscribed = true;
      // The server answers a sent position first. Only a miss reads messages.
      resuming = !!saved &&
        (connection(selection.sidecarId).resumingTranscript?.(
          selection.sessionID,
        ) ?? false);
      // Paging after a hit needs the signal a newest read would have made.
      if (resuming) {
        controller = new AbortController();
        armResumeTimer();
      } else void reacquireNewest("open");
    }
  };
  const paintPreview = (items: readonly Message[]) => {
    let content = attach(contentMetadata(state.content));
    const held = projection.messages().filter((message) =>
      projection.committed(message.id)
    );
    const { deleted } = acquired.preview(items, held);
    projection.reconcile(items);
    for (const messageID of deleted) {
      content = apply(content, { op: "message.remove", messageID });
    }
    if (!items.length) applyAuthoritativeHeldPreview(projection, items);
    return content;
  };
  const seedHeld = (
    held: HeldMessageWindow,
    pending: NonNullable<typeof boundaryRead>,
  ) => {
    if (
      !fetching || view === "deleted" ||
      held.items.some(({ sessionID }) => sessionID !== target.sessionID)
    ) return;
    if (hasBaseline) {
      if (!held.items.length) return;
      // The boundary certifies a read-only preview of the accepted projection.
      // Held bodies have no clock and cannot replace it or settle recovery.
      if (
        state.continuity === "missing" &&
        state.messageIDs.some((id) =>
          projection.committed(id) && projection.materialized(id)
        )
      ) {
        pending.retainedPreview = true;
        setState(() => {});
      }
      return;
    }
    if (!held.items.length && state.syncState !== "cached") return;
    setState((draft) => {
      draft.content = paintPreview(held.items);
      noteBodies(held.items, held.bodies);
      publishGaps(draft);
      const painted = held.items.length > 0;
      draft.syncState = painted ? "cached" : "idle";
      draft.loading = !painted;
      draft.continuity = painted ? "ready" : "loading";
    });
  };
  let retainedWindow = false;
  const addRow = (ids: Set<string>, key: string) => {
    const { records, repliesByID } = projection.state;
    for (
      const member of records.boundaries[key] ?? records.groups[key]?.members ??
        [key]
    ) {
      for (const id of repliesByID[member]?.messageIDs ?? []) ids.add(id);
    }
  };
  const trim = () => {
    if (opened || state.temperature !== "warm") return;
    const ordered = state.messageIDs.filter(projection.committed);
    const floor = retainedWindow
      ? MESSAGE_WINDOW_SIZE
      : MESSAGE_ADMISSION_WATERMARK;
    setState((draft) => {
      const retained = new Set([...ordered.slice(-floor), ...pins.keys()]);
      if (retainedWindow) {
        const { records } = projection.state;
        const rows = new Set<string>();
        const visible = new Set<string>();
        const anchor = interaction.anchor();
        if (anchor) rows.add(anchor.key);
        if (anchor && readingRange) {
          const first = ordered.indexOf(readingRange.first);
          const last = ordered.indexOf(readingRange.last);
          if (first >= 0 && last >= first) {
            for (const id of ordered.slice(first, last + 1)) visible.add(id);
          }
        }
        if (anchor) addRow(visible, anchor.key);
        acquired.leaseAnchor(visible);
        acquired.retainLeases(retained);
        for (const id of retained) {
          const reply = projection.entry(id)?.key;
          if (reply) {
            rows.add(
              records.owners[reply] ?? records.parents[reply]?.[0] ?? reply,
            );
          }
        }
        for (const row of rows) addRow(retained, row);
      } else {
        acquired.leaseAnchor([]);
        acquired.retainLeases(retained);
        for (const id of visited) retained.add(id);
      }
      const removed = new Set(ordered.filter((id) => !retained.has(id)));
      if (removed.size) {
        if (retainedWindow) acquired.trim(ordered, removed);
        else projection.park(acquired.evict(ordered, removed));
      }
      projection.retain(retained);
      if (removed.size && retainedWindow) publishGaps(draft);
    });
  };
  const canPromoteTopEdge = () =>
    !!selected && !repairingHead && !state.loading && !state.exhausted &&
    !state.pageError && !pendingRecovery &&
    state.continuity === "ready";
  const canReserve = () =>
    canPromoteTopEdge() && state.load?.state !== "loading";
  const reserve = () => {
    if (!canReserve() || state.paging || pagingOp) return;
    if (state.gaps.length) {
      if (
        state.temperature === "screen" && readingEdge &&
        viewportUnderfilled(readingEdge)
      ) {
        readingEdge = undefined;
        automatic = true;
        void owner.bridge(state.gaps[0].key);
        automatic = false;
      }
      return;
    }
    const ids = state.messageIDs;
    const first = range ? ids.indexOf(range.first) : -1;
    const nearTop = state.temperature === "screen" && readingEdge &&
      shouldPrefetchOlderEdge({
        ...readingEdge,
        hasOlder: !state.exhausted,
        exhausted: state.exhausted,
        loading: state.loading,
        paging: state.paging,
      });
    const watermark = ids.length < MESSAGE_ADMISSION_WATERMARK ||
      (acquired.next === undefined && state.temperature === "screen") ||
      (state.temperature === "screen" && first >= 0 &&
        first <= MESSAGE_ADMISSION_WATERMARK);
    // Selected newest-page admission has its own path. Do not grow the
    // resident tail on the first layout before source has intersected it.
    const fill = retainedWindow && ids.length < MESSAGE_WINDOW_SIZE &&
      (state.temperature !== "screen" || range !== undefined);
    if (watermark || nearTop || fill) {
      // Edge geometry is valid for one dispatch. The viewport reports a new
      // sample after anchoring the prepended page.
      if (nearTop) readingEdge = undefined;
      automatic = true;
      const work = watermark || nearTop
        ? owner.older()
        : paginate(undefined, undefined, undefined, 1);
      automatic = false;
      const length = ids.length;
      void work.then(() => {
        if (state.messageIDs.length > length) reserve();
      });
    }
  };
  const snapshotLifetime = new AbortController();
  const copyState = factory({ revision: 0 });
  const copySource = createReplyCopySource(
    (messageID) =>
      owner.snapshotPage(undefined, controller?.signal, {
        messageIDs: [messageID],
        bodyOnly: true,
      }),
    () =>
      copyState.update((draft) => {
        draft.revision++;
      }),
  );
  const releaseRequests = requests.subscribe(() =>
    setState((draft) => {
      draft.content = attach(contentMetadata(draft.content));
    })
  );
  const owner: TranscriptOwner = {
    created(receipt) {
      if (
        receipt.id !== target.sessionID || hasBaseline || state.info || creation
      ) return;
      creation = true;
      creationHasMessage = false;
      setState(() => {});
    },
    deliveryDiagnostics,
    progress: () => {
      const history = state.load?.state === "loading" && !state.loading &&
        !state.paging && state.continuity === "ready";
      const progress = readProgress.display(
        "page",
        history ? "Loading history" : readLabel,
      );
      return history && !progress.stalled
        ? { ...progress, text: "Loading history" }
        : progress;
    },
    projection,
    send(value) {
      projection.send(value);
      setState(() => {});
    },
    cancelSend(messageID, withdrawn) {
      projection.cancelSend(messageID, withdrawn);
      setState(() => {});
    },
    interaction,
    snapshotPage: (before, cancellation, scope) => {
      const signal = cancellation
        ? AbortSignal.any([snapshotLifetime.signal, cancellation])
        : snapshotLifetime.signal;
      return acquire(
        () =>
          connection(target.sidecarId).rpc.call(
            "history.messages",
            {
              sessionID: target.sessionID,
              before,
              ...(scope ? { scope } : {}),
            },
            snapshotPageRequestOptions(signal, scope),
          ),
        signal,
      );
    },
    nativeSource: sources.get,
    toolDetail: toolDetails.get,
    residentSource(messageID, text) {
      void binding.state.revision;
      void copyState.state.revision;
      const message = state.messagesByID[messageID];
      if (!message) return;
      const detached = copySource.text(message);
      if (!acquired.current(messageID)) return detached;
      if (message.role !== "assistant") {
        return message.parts.map(text).filter(Boolean).join("\n\n");
      }
      const turnID = message.replyTo ?? message.id;
      const reply = state.repliesByID[`reply:${turnID}`];
      const first = projection.boundary(turnID)?.firstID ?? message.replyTo;
      if (
        !reply || !state.exhausted &&
          !(first && projection.materialized(first) &&
            acquired.current(first)) ||
        reply.segments.some((segment) => !acquired.current(segment.messageID))
      ) return detached;
      return reply.segments.flatMap((segment) => segment.parts.map(text))
        .filter(Boolean).join("\n\n");
    },
    prepareSource(messageID, text) {
      const message = state.messagesByID[messageID];
      if (message?.role !== "assistant") return;
      const turnID = message.replyTo ?? messageID;
      if (
        !canPrepareReplyCopySource({
          selected: selected !== undefined,
          hasBaseline,
          syncState: state.syncState,
          messageID,
          boundary: projection.boundary(turnID),
        }) || owner.residentSource!(messageID, text) !== undefined
      ) return;
      const epoch = generation;
      return copySource.prepare(
        message,
        text,
        () =>
          generation === epoch && state.messagesByID[messageID] === message &&
          canPrepareReplyCopySource({
            selected: selected !== undefined,
            hasBaseline,
            syncState: state.syncState,
            messageID,
            boundary: projection.boundary(turnID),
          }),
      );
    },
    get state() {
      void binding.state.revision;
      return state;
    },
    subscribe,
    onToolCompleted(selection, listener) {
      const observer = {
        generation: selected?.sidecarId === selection.sidecarId &&
            selected?.sessionID === selection.sessionID
          ? toolGeneration
          : -1,
        delivered: new Set<string>(),
        listener,
      };
      toolListeners.add(observer);
      // Prompt bindings may mount after initial loading. Replay only completion
      // edges received live since open, never already-completed history.
      for (const message of state.content.messages) {
        for (const part of message.parts) {
          if (part.kind === "tool" && liveCompleted.has(part.id)) {
            deliverTool(part);
          }
        }
      }
      return () => {
        toolListeners.delete(observer);
      };
    },
    seedCachedPreview(preview, asScreen = false) {
      if (asScreen) opened = true;
      if (
        hasBaseline || view === "deleted" || state.syncState !== "idle" ||
        !preview.items.length
      ) return;
      setState((draft) => {
        draft.content = paintPreview(preview.items);
        paintBodies(preview);
        paintFacts(draft, preview);
        publishGaps(draft);
        draft.syncState = "cached";
        draft.loading = false;
        draft.continuity = "ready";
        if (asScreen) draft.temperature = "screen";
      });
    },
    clearCachedPreview() {
      if (hasBaseline || state.syncState !== "cached") return;
      saved = undefined;
      setState((draft) => {
        draft.content = paintPreview([]);
        paintFacts(draft, undefined);
        publishGaps(draft);
        draft.syncState = "idle";
        draft.loading = !!selected;
        draft.continuity = selected ? "loading" : "ready";
      });
    },
    flushCache: persistCachedWindow,
    temperature(value, retained = false) {
      if (value === "screen") opened = true;
      else if (value === "cold") opened = false;
      const retentionChanged = retainedWindow !== retained;
      retainedWindow = retained;
      const wakeScreen = (selectedNow: boolean) => {
        const activeResuming = syncResuming();
        const action = decideScreenWake({
          selectedNow,
          resuming: activeResuming,
          fetching: hasNewestActivity(),
          retryScheduled: retry !== undefined,
          hasPendingRecovery: !!pendingRecovery,
          missing,
          behind: state.behind,
          hasPageError: hasNewestPageError(),
          hasPolicy: !!policy(),
        });
        switch (action) {
          case "wait-resume":
            if (resumeTimer === undefined) armResumeTimer();
            if (
              state.behind &&
              (state.newerMessages.kind !== "waiting" ||
                state.newerMessages.reason !== "resume")
            ) {
              setState((draft) => {
                applyNewerMessages(draft, {
                  kind: "waiting",
                  reason: "resume",
                });
              });
            }
            return;
          case "recover-pending-now":
            if (pendingRecovery) schedule(pendingRecovery, true);
            return;
          case "catchup-reset":
            retryAttempt = 0;
            newerRetryCapped = false;
            void reacquireNewest("catchup");
            return;
          case "recovery-reset":
            retryAttempt = 0;
            newerRetryCapped = false;
            void reacquireNewest("recovery");
            return;
          case "catchup":
            void reacquireNewest("catchup");
            return;
          case "recovery":
            void reacquireNewest("recovery");
            return;
          case "noop":
            reconcileSettledNewer();
            return;
        }
      };
      if (value === state.temperature) {
        if (value !== "cold" && !selected) {
          open(target);
          return;
        }
        if (value === "screen") wakeScreen(false);
        if (retentionChanged && value !== "cold") {
          trim();
          reserve();
        }
        return;
      }
      const previous = state.temperature;
      setState((draft) => {
        draft.temperature = value;
      });
      if (value === "cold") {
        // Persist the last committed window before releasing the live projection.
        persistCachedWindow();
        readProgress.stop();
        projection.releaseCommittedSends();
        open(undefined, true);
        setState((draft) => {
          draft.recovering = [];
        });
        range = undefined;
        readingRange = undefined;
        readingEdge = undefined;
        visited.clear();
        pins.clear();
        toolListeners.clear();
      } else if (previous === "cold") open(target);
      else {
        if (value === "screen") {
          refreshAttention();
          wakeScreen(true);
        } else {
          retireReadNotice();
          retireAttention();
          reconcileSettledNewer();
        }
        trim();
        reserve();
      }
    },
    selected(value) {
      if (value && hasBaseline) {
        connection(target.sidecarId).firstPage?.(target.sessionID)();
      }
      if (value === selectedForTools) return;
      selectedForTools = value;
      toolGeneration++;
      liveCompleted.clear();
      baseline(state.content.messages);
    },
    viewport(value) {
      range = value;
      if (value) {
        readingRange = value;
        const ids = state.messageIDs;
        const first = ids.indexOf(value.first), last = ids.indexOf(value.last);
        if (first >= 0 && last >= first) {
          const visible = new Set(ids.slice(first, last + 1));
          acquired.visit(visible, visited);
        }
      }
      reserve();
    },
    prefetchOlder(edge) {
      readingEdge = edge;
      if (!edge) return;
      if (
        state.temperature === "screen" && !state.gaps.length &&
        shouldShowTopEdgePaging({
          ...edge,
          hasOlder: !state.exhausted,
          exhausted: state.exhausted,
          loading: state.loading,
        })
      ) {
        if (pagingOp && canPromoteTopEdge()) {
          promotePaging();
          return;
        }
        if (!pagingOp && !state.paging && canReserve()) {
          readingEdge = undefined;
          void owner.older();
          return;
        }
      }
      reserve();
    },
    async ensure(messageID, signal) {
      const lifetime = generation;
      signal?.throwIfAborted();
      const releasePin = pinMessages([messageID]);
      const ready = () =>
        projection.materialized(messageID) && acquired.current(messageID);
      const ended = () => !selected || lifetime !== generation;
      const cancelled = Promise.withResolvers<never>();
      const abort = () => cancelled.reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
      let observed = false;
      try {
        while (!ended() && (state.loading || missing || !ready())) {
          signal?.throwIfAborted();
          if (state.pageError) throw feedbackError(state.pageError);
          let work: Promise<void>;
          if (
            shouldJoinNewestRead({
              loading: state.loading,
              missing,
              syncState: state.syncState,
              fetching,
              resuming,
            })
          ) {
            // A clockless cached or held preview is not acquired coverage. Join
            // its newest-read lifetime instead of spinning on older().
            work = owner.latest(signal);
          } else if (state.exhausted) {
            throw missingMessage();
          } else if (!state.gaps.length && acquired.next != null && !pagingOp) {
            work = paginate(undefined, undefined, ready);
          } else work = owner.older();
          await Promise.race([work, cancelled.promise]);
          if (state.pageError) throw feedbackError(state.pageError);
        }
        if (ended()) {
          throw new DOMException("Transcript demand ended", "AbortError");
        }
        signal?.throwIfAborted();
        observed = true;
      } finally {
        signal?.removeEventListener("abort", abort);
        releasePin();
        // The resolving consumer uses the body next. Normal retention can
        // reclaim it on the next change, not during this handoff.
        if (!observed && !ended()) trim();
      }
    },
    latest(signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const lifetime = generation;
      return new Promise<void>((resolve, reject) => {
        let release = () => {};
        const finish = (error?: unknown) => {
          release();
          signal?.removeEventListener("abort", abort);
          if (error !== undefined) reject(error);
          else resolve();
        };
        const abort = () => finish(signal!.reason);
        const inspect = () => {
          if (
            !selected || generation !== lifetime || state.temperature === "cold"
          ) {
            finish(new DOMException("Transcript demand ended", "AbortError"));
          } else if (
            connection(target.sidecarId).connected && nativeConnected &&
            hasBaseline && !resuming && !fetching && !missing && clock &&
            authority &&
            state.continuity === "ready"
          ) {
            finish();
          } else if (!fetching && (state.pageError || state.error)) {
            const failure = state.pageError || state.error;
            if (failure) finish(feedbackError(failure));
          }
        };
        release = subscribe(inspect);
        signal?.addEventListener("abort", abort, { once: true });
        // A ready live stream already owns its newest end. Warm-tail trimming
        // may need a fresh *older continuation*, not another newest body read.
        // Missing authority uses the same generation-fenced recovery owner as
        // initial selection and reconnect. Cancelling a waiter never cancels it.
        if (
          selected && (missing || (!hasBaseline && !resuming)) && !fetching &&
          !pendingRecovery
        ) void reacquireNewest("latest");
        inspect();
      });
    },
    reconcile(messageIDs) {
      const absent = () => messageIDs.some((id) => !projection.committed(id));
      if (!absent() && state.continuity === "ready") return Promise.resolve();
      if (reconciling) return reconciling;
      const work = (async () => {
        // Do not cancel a newest-page acquisition with another read of the same
        // boundary. Its canonical install can already cover this send.
        if (fetching) {
          await new Promise<void>((resolve) => {
            const release = subscribe(() => {
              if (!fetching || !selected) {
                release();
                resolve();
              }
            });
          });
        }
        if (selected && (absent() || missing)) await reacquireNewest("send");
      })();
      const pending = work.finally(() => {
        if (reconciling === pending) reconciling = undefined;
      });
      return reconciling = pending;
    },
    pin(keys) {
      const release = pinMessages(keys);
      return () => {
        if (release()) trim();
      };
    },
    prefetchHead() {
      if (
        !selected || state.temperature !== "warm" || !state.behind ||
        fetching || missing || syncResuming()
      ) return Promise.resolve();
      return reacquireNewest("prefetch");
    },
    refetch: () => reacquireNewest("retry", true),
    latestPrompt: () => state.latestPrompt,
    usesMetadata: (ids) =>
      ids.has(target.sessionID) || projection.usesMetadata(ids),
    receive(sidecarId: string, frame: ServerFrame): void {
      if (sidecarId !== target.sidecarId) return;
      if (frame.t === "harness") {
        const owner = requestEntry(target.sessionID)?.owner ??
          state.info?.owner;
        const status = frame.roster?.instances.find(({ id }) => id === owner)
          ?.status ??
          (frame.target && owner === frame.target.id
            ? frame.target.status
            : frame.target && owner
            ? undefined
            : frame.state);
        if (status === undefined) return;
        const linked = status === "connected";
        if (
          (frame.target?.status ?? frame.state) !== "connected" &&
          (!frame.target || !owner || frame.target.id === owner)
        ) retireAttention();
        if (!linked) uninterruptedLive = false;
        if (nativeConnected !== linked) {
          nativeConnected = linked;
          if (linked) {
            retryAttempt = 0;
            newerRetryCapped = false;
            if (
              pendingRecovery ||
              missing && !fetching && !hasNewestPageError()
            ) {
              schedule(pendingRecovery, true);
            } else if (
              state.behind && state.temperature === "screen" && !fetching &&
              !syncResuming() && !hasNewestPageError()
            ) {
              void reacquireNewest("catchup");
            }
          }
          // Readiness changes even when last-good bodies and their clocks stay.
          setState(() => {});
        }
      }
      if (
        frame.t === "harness" && readFacts && readFacts.phase !== "ready"
      ) {
        readFacts = {
          ...readFacts,
          wait: nativeConnected
            ? "waiting for the newest page"
            : "native unavailable",
        };
        readProgress.receive("page", readFacts);
      }
      const indexed = frame.t === "index.snapshot" || frame.t === "index.patch";
      const known = indexed ? entry(sidecarId, target.sessionID) : undefined;
      if (known?.deleted) {
        // The tab's choice survives cooling, but not deletion of a cold body.
        void cache?.deleteTranscript(target.sessionID);
        interaction.clear();
        retireScope?.(scope);
      }
      if (!selected || selected.sidecarId !== sidecarId) return;
      if (frame.t === "load.chunk") {
        const pending = boundaryRead;
        if (
          !pending || frame.epoch !== pending.epoch ||
          !connection(sidecarId).rpc.requests.matches(
            pending.intent,
            frame.request,
          ) ||
          frame.data.kind !== "message-page"
        ) return;
        if (frame.data.page && !pending.streamed) {
          if (
            frame.load.id !== pending.intent.key ||
            frame.load.scope.kind !== "session-messages" ||
            frame.load.scope.sessionID !== target.sessionID ||
            frame.load.boundary.kind !== "page" ||
            frame.load.boundary.before !== pending.before ||
            frame.load.boundary.limit !== MESSAGE_PAGE_SIZE ||
            frame.load.revision <= pending.revision
          ) return;
          const page = restoreBodies(frame.data.page, pending.offered);
          // The final result repeats the page, or asks for a fresh read.
          if (!page) return;
          pending.streamed = true;
          pending.deliver?.({ ...page, load: frame.load });
          return;
        }
        if (!coverage(frame.load)) return;
        if (
          boundaryRead === pending && fetching &&
          pending.before === undefined && !frame.data.page &&
          frame.load.state === "loading" &&
          frame.load.generation === "pending" &&
          frame.load.revision === 0
        ) {
          if (!hasBaseline) pending.replayStart = buffer.length;
          const held = frame.data.held &&
            restoreBodies(frame.data.held, pending.offered);
          if (held) seedHeld(held, pending);
        }
        // Body pages are atomic. Progress cannot install partial source or retire
        // a content clock; only the coordinated page result can do that.
        if (frame.load.state === "complete" && readFacts) {
          readStage("ready", readFacts.generation, state.messageIDs.length);
        }
        return;
      }
      if (indexed) {
        requests.retireSessions((id) => !!entry(sidecarId, id)?.deleted);
        const busyChanged = syncWork();
        if (projection.helpers(helper) || busyChanged) {
          setState((draft) => {
            draft.content = attach(contentMetadata(draft.content));
          });
        }
        if (
          !!known?.deleted !== (view === "deleted") ||
          (!subscribed && view !== "deleted")
        ) open(selected, true);
        else if (known?.deleted) {
          setState((draft) => {
            draft.deleted = known;
          });
        }
        return;
      }
      if (view === "deleted") return;
      if (frame.t === "bootstrap.complete") {
        refreshAttention("bootstrap");
        return;
      }
      if (frame.t === "transcript.invalidated") {
        const key = transcriptInvalidationOwner(frame, witnessOwner());
        if (!key) return;
        const ownerChanged = frame.reason === "owner-changed" &&
          (observedWitness?.owner.instanceID !== key.instanceID ||
            state.info?.owner !== key.instanceID);
        if (ownerChanged) {
          replacedEpoch = lastClock?.epoch ?? clock?.epoch ??
            serverHead?.clock?.epoch ?? replacedEpoch;
          authority = undefined;
          observedWitness = { owner: key, version: frame.version };
          scheduledWake = undefined;
          ownerMismatchRetried = false;
          clock = lastClock = undefined;
          serverHead = undefined;
          seenEpochs.clear();
          epochsBeforeHead = new Set();
          newerRetryCapped = false;
          resetMutations();
          uninterruptedLive = false;
          sources.invalidate();
          toolDetails.invalidate();
          missing = true;
          setState((draft) => {
            draft.serverHead = undefined;
            draft.behind = false;
            applyNewerMessages(draft, { kind: "idle" });
          });
          void reacquireNewest("invalidated");
          return;
        }
        if (!observeWitness({ owner: key, version: frame.version })) return;
        if (
          authority && (compareOwnedTranscriptVersion(
              readOwner(state.info?.owner),
              authority,
              key,
              frame.version,
            ) ?? -1) >= 0
        ) {
          return;
        }
        if (fetching && !hasBaseline) {
          return;
        }
        clock = undefined;
        uninterruptedLive = false;
        sources.invalidate();
        toolDetails.invalidate();
        missing = true;
        void reacquireNewest("invalidated");
        return;
      }
      if (frame.t === "welcome") {
        retireAttention();
        uninterruptedLive = false;
        observedWitness = scheduledWake = undefined;
        ownerMismatchRetried = false;
        retryAttempt = 0;
        newerRetryCapped = false;
        cancelReadRetry();
        clearResumeTimer();
        if (
          state.retryOlderPage !== undefined && state.pageError === undefined
        ) {
          pendingOlderRetry = undefined;
          olderRetryAction = undefined;
          setState((draft) => {
            draft.retryOlderPage = undefined;
          });
        }
        resuming =
          connection(sidecarId).resumingTranscript?.(target.sessionID) ?? false;
        if (resuming) {
          armResumeTimer();
          setState((draft) => {
            applyNewerMessages(
              draft,
              draft.behind
                ? { kind: "waiting", reason: "resume" }
                : { kind: "idle" },
            );
          });
        } else {
          resumeMiss();
        }
        return;
      }
      if (frame.t === "transcript.resume") {
        if (frame.sessionID !== target.sessionID || !resuming) return;
        resuming = false;
        clearResumeTimer();
        try {
          if (resume(frame.delta)) {
            return;
          }
        } catch (cause) {
          console.error("Transcript resume diagnostic", target, cause);
        }
        resumeMiss();
        return;
      }
      if (frame.t === "content.head") {
        if (frame.sessionID !== selected.sessionID) return;
        syncResuming();
        const nextHead: TranscriptServerHead = {
          ...(frame.clock ? { clock: frame.clock } : {}),
          ...(frame.messageID ? { messageID: frame.messageID } : {}),
          ...(frame.updatedAt !== undefined
            ? { updatedAt: frame.updatedAt }
            : {}),
        };
        let advanced = false;
        if (isServerHeadNewer(nextHead, serverHead)) {
          // A head without a clock must never borrow the clock of an older head.
          serverHead = nextHead;
          epochsBeforeHead = new Set(seenEpochs);
          headVersion = ++headSeq;
          advanced = true;
        }
        const behind = isTranscriptBehind(clock, serverHead, hasMessage);
        if (!behind) serverHead = undefined;
        if (
          state.behind !== behind || state.serverHead !== serverHead ||
          (behind && state.newerMessages.kind === "idle")
        ) {
          setState((draft) => {
            draft.serverHead = serverHead;
            draft.behind = behind;
            if (!behind) {
              newerRetryCapped = false;
              applyNewerMessages(draft, { kind: "idle" });
            } else if (resuming) {
              applyNewerMessages(draft, { kind: "waiting", reason: "resume" });
            } else if (!policy()) {
              applyNewerMessages(draft, {
                kind: "waiting",
                reason: policyWaitReason(),
              });
            } else if (draft.temperature === "screen" && fetching) {
              applyNewerMessages(
                draft,
                readAdmitted
                  ? { kind: "loading" }
                  : { kind: "waiting", reason: "lane" },
              );
            }
          });
        }
        if (!behind) return;
        if (resuming) {
          if (resumeTimer === undefined) armResumeTimer();
          return;
        }
        if (state.temperature === "screen" && !fetching) {
          // A new head reads at once (including from capped failed or
          // waiting-retry state, and recovers missing=true without pendingRecovery).
          if (
            advanced || !missing || !pendingRecovery ||
            state.newerMessages.kind === "failed"
          ) {
            retryAttempt = 0;
            newerRetryCapped = false;
            void reacquireNewest("catchup");
          } else {
            reconcileSettledNewer();
          }
        }
        return;
      }
      if (frame.t !== "content") return;
      if (isAttentionOp(frame.event)) {
        if (
          !belongsToSession(
            frame.sessionID,
            selected.sessionID,
            (id) => entry(sidecarId, id),
          )
        ) {
          // Route evidence can trail live attention under Inbox credit.
          // Join the permission owner's scoped inventory without restarting
          // it (or refreshing the unrelated question lifetime).
          if (
            (frame.event.op === "question.upsert" ||
              frame.event.op === "question.remove") &&
            !entry(sidecarId, frame.sessionID)
          ) refreshAttention();
          if (
            frame.event.op === "permission.upsert" &&
            state.temperature === "screen" &&
            !entry(sidecarId, frame.sessionID)
          ) {
            void connection(sidecarId).readPermissions(
              selected.sessionID,
              requestEntry,
              attentionProofs.get("permission")?.abort.signal,
            ).catch(() => {});
          }
          return;
        }
      } else if (frame.sessionID !== selected.sessionID) return;
      const previousClock = clock;
      try {
        if (frame.event.op === "part.upsert") notePart(frame.event.part, true);
        if (frame.event.op === "message.upsert") {
          baseline([frame.event.message]);
        }
        if (isAttentionOp(frame.event) && attentionReads) {
          const event = frame.event;
          const key = event.op === "question.upsert"
            ? event.request.id
            : event.op === "question.remove"
            ? event.requestID
            : undefined;
          if (key) {
            const settings = policy()!;
            const bytes =
              new TextEncoder().encode(JSON.stringify(event)).byteLength;
            if (
              ++attentionReads.count > settings.replayops ||
              attentionReads.bytes + bytes > settings.replaybytes
            ) invalidate();
            else {
              attentionReads.bytes += bytes;
              attentionReads.events.set(key, event);
            }
          }
        }
        if (isAttentionOp(frame.event)) {
          setState((draft) => {
            draft.content = apply(draft.content, frame.event);
          });
          return;
        }
        if (frame.event.op === "stream.reconcile") {
          invalidate();
          return;
        }
        if (missing) return;
        if (!frame.clock) {
          deliveryDiagnostics.record({
            ...target,
            operation: frame.event.op,
            previous: previousClock,
            state: "gap",
            reason: "Content publication has no clock",
          });
          invalidate();
          return;
        }
        if (fetching) {
          const settings = policy()!;
          const value = { clock: frame.clock, event: frame.event };
          const bytes =
            new TextEncoder().encode(JSON.stringify(value)).byteLength;
          if (
            buffer.length >= settings.replayops ||
            bufferBytes + bytes > settings.replaybytes
          ) {
            invalidate();
            return;
          }
          buffer.push(value);
          bufferBytes += bytes;
          if (
            creation && !creationHasMessage &&
            frame.event.op === "message.upsert"
          ) {
            creationHasMessage = true;
            setState(() => {});
          }
        } else {
          const duplicate = clock?.epoch === frame.clock.epoch &&
            frame.clock.seq <= clock.seq;
          if (!accept({ clock: frame.clock, event: frame.event })) {
            deliveryDiagnostics.record({
              ...target,
              operation: frame.event.op,
              clock: frame.clock,
              previous: previousClock,
              state: "gap",
            });
            invalidate();
            return;
          }
          if (duplicate) return;
          noteMutation({ clock: frame.clock, event: frame.event });
          const insertion = projection.insertion(
            "live-commit",
            frame.event.op === "message.upsert" ? [frame.event.message.id] : [],
          );
          setState((draft) => {
            applyLive(draft, frame.event, uninterruptedLive);
            draft.clock = clock;
            if (serverHead) {
              const stillBehind = isTranscriptBehind(
                clock,
                serverHead,
                hasMessage,
              );
              if (!stillBehind) {
                serverHead = undefined;
                newerRetryCapped = false;
                if (!missing) resetReadRetry();
                applyNewerMessages(draft, { kind: "idle" });
              }
              draft.serverHead = serverHead;
              draft.behind = stillBehind;
            }
            if (clock) seenEpochs.add(clock.epoch);
            draft.insertion = insertion(draft.revision + 1) ?? draft.insertion;
            if (frame.event.op === "message.remove" && draft.gaps.length) {
              publishGaps(draft);
            }
          });
          lastClock = clock;
          if (shouldFlushCacheNow(frame.event, isCommittedMessage)) {
            persistCachedWindow();
          }
          if (
            frame.event.op === "message.upsert" ||
            frame.event.op === "message.remove"
          ) trim();
          deliveryDiagnostics.record({
            ...target,
            operation: frame.event.op,
            clock,
            state: "accepted",
            ...(frame.event.op === "message.upsert"
              ? { messageID: frame.event.message.id }
              : {}),
          });
        }
      } catch (cause) {
        deliveryDiagnostics.record({
          ...target,
          operation: frame.event.op,
          clock: frame.clock,
          previous: previousClock,
          state: "projection-error",
          reason: cause instanceof Error ? cause.message : String(cause),
        });
        console.error("Transcript projection diagnostic", {
          ...target,
          clock: frame.clock,
          operation: frame.event.op,
        }, cause);
        invalidate();
      }
    },
    older(): Promise<void> {
      if (pagingOp) {
        if (!automatic) promotePaging();
        return pagingOp.work;
      }
      if (repairingHead) return repairingHead;
      if (!selected || state.loading || state.paging) return Promise.resolve();
      if (
        olderJoinsNewestRead({
          hasBaseline,
          fetching,
          syncState: state.syncState,
        })
      ) {
        // A painted cached preview has no older cursor yet. Its newest read
        // owns the window (and reports its own failure); join, don't repeat.
        return owner.latest().catch(function newestReadOwnsFailure() {});
      }
      if (state.retryOlderPage) return state.retryOlderPage();
      if (state.gaps.length && !missing && acquired.frontier != null) {
        return owner.bridge();
      }
      if (acquired.next !== undefined && !missing) return paginate();
      const lifetime = generation;
      const work = reacquireNewest("head-repair").then(() => {
        if (
          generation !== lifetime || verdicts?.refused(target) !== undefined
        ) return;
        if (!missing && !state.pageError) return owner.bridge();
        if (retry !== undefined || hasNewestPageError()) {
          pendingOlderRetry = () => owner.bridge();
        }
      }).finally(() => {
        if (repairingHead === work) repairingHead = undefined;
      });
      return repairingHead = work;
    },
    bridge(key) {
      if (pagingOp) return pagingOp.work;
      if (key && !state.gaps.some((gap) => gap.key === key)) {
        return Promise.resolve();
      }
      return paginate(state.gaps[0]?.key, key);
    },
    stop(): void {
      persistCachedWindow();
      stopEntities?.();
      releaseRequests();
      snapshotLifetime.abort();
      readProgress.stop();
      interaction.clear();
      retireScope?.(scope);
      retireDirectoryNotice();
      sources.stop();
      toolDetails.stop();
      owner.temperature("cold");
    },
  };
  const paginate = (
    gapKey?: string,
    requested = gapKey,
    until?: () => boolean,
    pages?: number,
    failedCursor?: MessageCursor,
    isAutomatic = automatic,
  ): Promise<void> => {
    const waitingForNewest = !!(fetching || newestRead);
    if (
      !selected || state.loading || state.paging || pagingOp ||
      (missing && !waitingForNewest)
    ) {
      return Promise.resolve();
    }
    let lease: ReturnType<typeof acquired.leasePage> = undefined;
    if (waitingForNewest) {
      // Exhausted transcript with no gaps has nothing to wait for.
      if (acquired.next === null && !state.gaps.length) {
        return Promise.resolve();
      }
      if (
        failedCursor !== undefined && acquired.next !== failedCursor &&
        !state.gaps.some((gap) => gap.older === failedCursor)
      ) {
        return Promise.resolve();
      }
    } else {
      lease = acquired.leasePage();
      if (!lease) return Promise.resolve();
      if (failedCursor !== undefined && lease.before !== failedCursor) {
        lease.release();
        return Promise.resolve();
      }
    }
    const limit = pages ?? policy()?.bridgepages ?? 1;
    const target = selected,
      id = generation;
    let request = load;
    let repair = false;
    let published = false;
    const retain = !isAutomatic && !gapKey;
    const showStatus = shouldShowPagingStatus({
      automatic: isAutomatic,
      gapKey: isAutomatic ? undefined : gapKey,
      messageCount: state.messageIDs.length,
    });
    const label = "Loading earlier messages";
    if (retain) {
      for (const message of state.content.messages) visited.add(message.id);
    }
    const olderAbort = new AbortController();
    olderRetryAction = undefined;
    if (pendingOlderRetry) {
      pendingOlderRetry = undefined;
      if (!missing && !state.behind) cancelReadRetry();
    }
    const op: PagingOperation = {
      abort: olderAbort,
      waitingForNewest,
      work: Promise.resolve(),
    };
    pagingOp = op;
    const clearPreviousError = !missing &&
      (!waitingForNewest || state.retryOlderPage !== undefined);
    if (
      showStatus || gapKey ||
      (clearPreviousError &&
        (state.error !== undefined || state.pageError !== undefined ||
          state.retryOlderPage !== undefined))
    ) {
      setState((draft) => {
        if (showStatus) draft.paging = true;
        if (clearPreviousError) {
          draft.error = undefined;
          draft.pageError = undefined;
          draft.retryOlderPage = undefined;
        }
        bridging = gapKey ? { key: gapKey } : undefined;
        if (gapKey) publishGaps(draft);
      });
    } else {
      bridging = undefined;
    }
    const waitForNewest = async (): Promise<boolean> => {
      try {
        while (
          !isPagingRetired(op) &&
          generation === id && selected && (newestRead || fetching)
        ) {
          const pending = newestRead;
          if (!pending) break;
          await pending;
        }
      } finally {
        op.waitingForNewest = false;
      }
      if (isPagingRetired(op) || generation !== id || !selected) {
        return false;
      }
      if (missing && retry !== undefined) {
        pendingOlderRetry = () =>
          paginate(gapKey, requested, until, limit, failedCursor, isAutomatic);
        return false;
      }
      request = load;
      lease = acquired.leasePage();
      if (!lease) return false;
      if (failedCursor !== undefined && lease.before !== failedCursor) {
        lease.release();
        lease = undefined;
        return false;
      }
      return true;
    };
    const read = async () => {
      try {
        if (waitingForNewest) {
          if (!(await waitForNewest())) return;
        }
        for (let i = 0; i < limit && lease;) {
          const boundary = lease;
          const { before } = boundary;
          const progressGeneration = `${id}:${request}:older:${
            before ?? "tail"
          }`;
          if (showStatus) {
            readLabel = label;
            readStage("queued", progressGeneration);
          }
          let consumed: TranscriptReadWitness | undefined;
          const replaced = (result: TranscriptSuperseded) => {
            if (
              !current(id, request) || isPagingRetired(op) ||
              !boundary.current()
            ) return;
            reconcileSuperseded(
              result,
              consumed,
              () =>
                paginate(
                  gapKey,
                  requested,
                  until,
                  limit - i,
                  undefined,
                  isAutomatic,
                ),
            );
          };
          const stepAbort = new AbortController();
          op.stepAbort = stepAbort;
          const stepSignal = AbortSignal.any([
            olderAbort.signal,
            stepAbort.signal,
          ]);
          const outcome = await readBoundary(
            before,
            stepSignal,
            false,
            () => {
              consumed = readWitness();
              if (showStatus && pagingOp === op) {
                readStage("reading", progressGeneration);
              }
            },
            (result) => {
              // Its bodies already painted, so only repair the head.
              if (current(id, request) && !isPagingRetired(op)) {
                reconcileSuperseded(result, consumed);
              }
            },
            (error) => {
              if (current(id, request) && !isPagingRetired(op)) {
                failNewest(error, label, isAutomatic);
              }
            },
          );
          if (op.stepAbort === stepAbort) op.stepAbort = undefined;
          if (isPagingRetired(op)) return;
          if (op.waitingForNewest) {
            boundary.release();
            lease = undefined;
            if (!(await waitForNewest())) return;
            continue;
          }
          if (!current(id, request)) return;
          if (!boundary.current()) {
            boundary.release();
            lease = acquired.leasePage();
            repair = !lease && acquired.frontier === undefined;
            continue;
          }
          if (outcome.kind === "superseded") {
            replaced(outcome);
            return;
          }
          if (outcome.kind === "failed") throw outcome.reason;
          const page = outcome.value;
          if (boundaryRead) boundaryRead.deliver = undefined;
          const acceptedCoverage = page.load ? coverage(page.load) : false;
          const clearLoad = !acceptedCoverage && !boundaryRead?.streamed;
          if (
            page.sessionID !== target.sessionID ||
            page.from.epoch !== page.clock.epoch ||
            page.from.seq > page.clock.seq
          ) {
            throw new Error("Invalid earlier message page");
          }
          if (
            page.clock.epoch !== clock?.epoch || !authority ||
            (compareOwnedTranscriptVersion(
                readOwner(page.session.owner),
                page.version,
                readOwner(state.info?.owner),
                authority,
              ) ?? -1) !== 0 ||
            mutationEpoch === page.clock.epoch && page.clock.seq < mutationFloor
          ) {
            replaced(
              supersededTranscript({
                owner: readOwner(page.session.owner),
                version: page.version,
                clock: clock ?? page.clock,
              }),
            );
            return;
          }
          const pageIDs = new Set(page.items.map(({ id }) => id));
          let loaded = { ...emptyContent(), messages: page.items };
          const tombstones = new Set<string>();
          const retained = firstRetained(), pageFirst = page.items[0];
          const first = retained &&
              (!pageFirst || compareMessages(retained, pageFirst) < 0)
            ? retained
            : pageFirst;
          const newer = (id: string) => newerMutation(id, page.clock);
          for (const { event } of page.catchup) {
            if (event.op === "message.remove" && !newer(event.messageID)) {
              tombstones.add(event.messageID);
            } else if (event.op === "message.upsert") {
              tombstones.delete(event.message.id);
            }
            if (outsideAcquiredRange(event, first, page.older !== null)) {
              continue;
            }
            loaded = reduce(loaded, event);
          }
          // Catchup can carry off-page headers without their bodies. The live
          // stream owns current off-page rows even when the page clock is ahead.
          // On-page bodies still must not roll back current rows.
          const messages = loaded.messages.filter((message) =>
            !newer(message.id)?.removed && (
              !projection.materialized(message.id) ||
              !acquired.current(message.id) ||
              (pageIDs.has(message.id) && page.clock.seq >= clock!.seq)
            )
          );
          const { deleted } = boundary.extend(page, {
            // The raw page is a spatial witness, but not evidence against a
            // newer accepted mutation. Admitted bodies replay after page proof.
            retain: (id) => newer(id) !== undefined,
            bodies: messages,
          })!;
          i++;
          if (retain) {
            for (const message of messages) visited.add(message.id);
          }
          baseline(messages);
          const added = messages.some((m) => !projection.materialized(m.id));
          const gaps = acquired.gaps();
          const next = acquired.frontier;
          let again = i < limit && next != null &&
            (requested ? gaps.some(({ key }) => key === requested) : !added);
          const insertion = projection.insertion(
            "older-page",
            messages.map(({ id }) => id),
          );
          // Samples taken during the read describe the old layout. A sample
          // reported after this publication belongs to the prepended page.
          readingEdge = undefined;
          published = true;
          unsaved = true;
          if (cache?.principal) saveSoon();
          setState((draft) => {
            projection.reconcile(
              messages,
              page.catchup.length ? undefined : page,
            );
            // A body changed by catchup is no longer the one the digest names.
            noteBodies(
              page.items.filter((item) => messages.includes(item)),
              page.bodies,
            );
            let content = draft.content;
            for (const { id: messageID } of page.items) {
              if (newer(messageID)?.removed) tombstones.add(messageID);
            }
            for (const messageID of new Set([...deleted, ...tombstones])) {
              content = apply(content, { op: "message.remove", messageID });
            }
            projection.helpers(helper);
            projection.boundaries(
              Object.values(page.turns).map((turn) => turn.boundary),
            );
            draft.questionTurns = mergeQuestionTurns(draft.questionTurns, page);
            draft.insertion = insertion(draft.revision + 1) ?? draft.insertion;
            const reread = new Set(messages.map(({ id }) => id));
            draft.content = attach({
              ...contentMetadata(content),
              recovering: [
                ...(content.recovering ?? []).filter(({ messageID }) =>
                  !reread.has(messageID)
                ),
                ...page.recovering.filter(({ messageID }) =>
                  reread.has(messageID)
                ),
              ],
            });
            if (until?.()) again = false;
            bridging = again && requested && gaps[0]
              ? { key: gaps[0].key }
              : undefined;
            publishGaps(draft);
            draft.paging = showStatus ? again : draft.paging && again;
            if (clearLoad) draft.load = undefined;
          });
          if (showStatus && (!page.load || page.load.state === "complete")) {
            readStage("ready", progressGeneration, page.items.length);
          }
          if (boundaryRead) boundaryRead.painted = true;
          finishCoverage();
          if (!boundaryRead?.streamed || page.load?.state === "complete") {
            readRecovered();
          }
          if (!again || next == null) return;
          lease = acquired.leasePage();
          boundary.release();
        }
      } catch (error) {
        if (
          pagingOp === op && current(id, request) && lease?.current() &&
          !isCancellation(error)
        ) {
          const cursor = lease.before;
          const failedGap = bridging?.key;
          const retry = () =>
            generation === id && state.retryOlderPage === retry
              ? paginate(failedGap, requested, undefined, 1, cursor)
              : Promise.resolve();
          const disposition = handleReadFailure(error, label, isAutomatic);
          const recover = disposition === "transient-silent" &&
            isTransientTranscriptReadFailure(error);
          const retryPage = disposition === "terminal-missing"
            ? undefined
            : retry;
          const olderFailure = failureValue(error);
          const nextErrors = nextOlderPageFailureError({
            recover,
            missing,
            existingError: state.error,
            existingPageError: state.pageError,
            olderFailure,
            retryPage,
          });
          const olderLoader = () =>
            paginate(failedGap, requested, undefined, 1, cursor);
          olderRetryAction = nextErrors.retryOlderPage
            ? olderLoader
            : undefined;
          setState((draft) => {
            draft.paging = false;
            draft.load = undefined;
            draft.error = nextErrors.error;
            draft.pageError = nextErrors.pageError;
            draft.retryOlderPage = nextErrors.retryOlderPage;
            if (failedGap) {
              bridging = {
                key: failedGap,
                failure: recover ? undefined : olderFailure,
                retry: nextErrors.retryOlderPage,
              };
            }
            publishGaps(draft);
          });
          if (nextErrors.deferOlderRetry) {
            pendingOlderRetry = olderLoader;
            if (recover && nextErrors.retryOlderPage) {
              schedule(() => void retry());
            }
          }
        }
      }
    };
    const work = read().finally(() => {
      op.waitingForNewest = false;
      lease?.release();
      if (pagingOp !== op) return;
      pagingOp = undefined;
      if (current(id, request)) {
        if (
          readFacts?.generation === `${id}:${request}:older:top` &&
          state.load?.state !== "loading"
        ) {
          readStage("ready", readFacts.generation);
        }
        if (state.paging) {
          setState((draft) => {
            draft.paging = false;
            bridging = undefined;
            publishGaps(draft);
          });
        }
        trim();
        if (!published) readingEdge = undefined;
        if (repair) return owner.older();
        if (readingEdge) reserve();
      }
    });
    op.work = work;
    return work;
  };
  const refreshWork = () => {
    if (syncWork()) {
      setState((draft) => {
        draft.content = attach(contentMetadata(draft.content));
      });
    }
  };
  const stopEntities = entities?.observeChanges(
    refreshWork,
    workKey,
  );
  refreshWork();
  return owner;
}
