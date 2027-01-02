// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClockedContent,
  collapseMessageTools,
  collapseToolCall,
  type ContentClock,
  type ContentOp,
  type IndexMetadata,
  isAssistantTerminal,
  isAttentionOp,
  type MessagePolicy,
  type Part,
  type TranscriptDelta,
} from "@otk/protocol";

export type SessionRunState = IndexMetadata["status"];
export type ContentDeliveryTier = "full" | "head" | "drop";

export type ResumeDeliveryDecision =
  | {
    kind: "resume";
    delta: TranscriptDelta | undefined;
    urgent: boolean;
  }
  | {
    kind: "head-miss";
    clock: ContentClock;
    messageID?: string;
    urgent: false;
  };

export interface CollapsedPartSink {
  set(sessionID: string, messageID: string, part: Part): void;
  deletePart?(sessionID: string, messageID: string, partID: string): void;
  deleteMessage?(sessionID: string, messageID: string): void;
  deleteSession?(sessionID: string): void;
}

export interface PromptResponseWindow {
  readonly sessionID: string;
  /** Sliding idle-TTL activity timestamp. */
  armedAt: number;
  /** New-turn fence, never advanced by continuation or dedup re-arms. */
  turnArmedAt: number;
  armGeneration: number;
  pendingPromptIDs: Set<string>;
  knownPromptIDs: Set<string>;
  settledTurnIDs: Set<string>;
  seenIntentKeys: Set<string>;
  observedUserMessageIDs: Set<string>;
  observedAssistantTurnIDs: Set<string>;
  queuedTurns: number;
  hasResponseActivity: boolean;
  continuationOnly: boolean;
  observedBusy: boolean;
  retiring: boolean;
  lastClock?: ContentClock;
}

export interface SettledResponseWatermark {
  readonly sessionID: string;
  readonly settledAt: number;
  readonly clock?: ContentClock;
}

export interface ArmPromptOptions {
  promptMessageID?: string;
  intentKey?: string;
  continuation?: boolean;
  sessionBusy?: boolean;
}

export interface PromptResponseRegistryOptions {
  ttlMs?: number;
  settledWatermarkTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
  scheduleRetire?: (run: () => void) => void;
  /** Prompt Ledger pending-prompt authority so preceding turns never disarm queued prompts. */
  hasPendingPrompt?: (sessionID: string) => boolean;
  /** Live busy/retry authority so fixed TTL never expires an actively running session. */
  isSessionBusy?: (sessionID: string) => boolean;
  /** Notified whenever an armed window retires/disarms so delivery leases can release. */
  onRetire?: (
    sessionID: string,
    settled: boolean,
    reason: ArmedWindowRetireReason,
  ) => void;
}

export const MAX_SETTLED_TURN_IDS = 64;

export type ArmedWindowRetireReason =
  | "turn-settlement"
  | "fallback-terminal-assistant"
  | "index-idle"
  | "session-deleted"
  | "ttl-expired"
  | "evicted"
  | "disarmed"
  | "cleared";

export type SettlementClassification =
  | "match"
  | "unattributed"
  | "prior-active-turn"
  | "ignore-historical"
  | "ignore-foreign";

export type ContentObservationOutcome =
  | { action: "none" }
  | { action: "retired"; reason: ArmedWindowRetireReason }
  | { action: "scheduled-retire"; reason: ArmedWindowRetireReason }
  | { action: "ignored-historical-settlement" }
  | { action: "ignored-foreign-settlement" }
  | { action: "ignored-historical-assistant" }
  | { action: "consumed-prior-turn" };

const DEFAULT_ARMED_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_SETTLED_WATERMARK_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ARMED_SESSIONS = 256;
export const ARMED_ORDERED_MIN_OPS = 2048;
export const ARMED_ORDERED_MIN_BYTES = 8 * 1024 * 1024;
const DEFAULT_JOURNAL_MAX_OPS = 512;
const DEFAULT_JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_JOURNAL_MAX_SESSIONS = 128;
const DEFAULT_JOURNAL_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const journalEncoder = new TextEncoder();

/** Resolve the armed ordered background lane and journal op cap. Production
 * configs (`replayops >= 128`) scale up to at least 2048 ops so long multi-step
 * turns never overflow to `content.head`, while small test-injected policies
 * (`replayops < 128`) retain their exact small-cap overflow bounds. */
export function resolveOrderedLaneOps(
  replayops: number,
  explicit?: number,
): number {
  if (explicit !== undefined) return explicit;
  return replayops >= 128
    ? Math.max(replayops * 16, ARMED_ORDERED_MIN_OPS)
    : replayops;
}

/** Resolve the armed ordered background lane and journal byte cap. Production
 * configs (`replaybytes >= 4 MiB`) scale up to at least 8 MiB while small
 * test-injected policies preserve exact small-cap overflow bounds. */
export function resolveOrderedLaneBytes(
  replaybytes: number,
  explicit?: number,
): number {
  if (explicit !== undefined) return explicit;
  return replaybytes >= 4 * 1024 * 1024
    ? Math.max(replaybytes * 2, ARMED_ORDERED_MIN_BYTES)
    : replaybytes;
}

/** Compute armed background outbox and journal budgets from `MessagePolicy`. */
export function armedDeliveryLimits(
  policy: Pick<MessagePolicy, "replayops" | "replaybytes">,
): {
  maxOrderedOps: number;
  maxOrderedBytes: number;
  journalMaxOps: number;
  journalMaxBytes: number;
} {
  const maxOrderedOps = resolveOrderedLaneOps(policy.replayops);
  const maxOrderedBytes = resolveOrderedLaneBytes(policy.replaybytes);
  return {
    maxOrderedOps,
    maxOrderedBytes,
    journalMaxOps: maxOrderedOps,
    journalMaxBytes: maxOrderedBytes,
  };
}

/** Optional in-place compaction key for UNCLOCKED ordered frames only.
 * Clocked frames must NEVER use compaction so strict client `seq` contiguity
 * is always preserved. */
export function canCompactUnclockedOrdered(
  event: ContentOp,
): string | undefined {
  if (event.op === "part.upsert") {
    return `part.upsert:${event.messageID}:${event.part.id}`;
  }
  if (event.op === "message.upsert" && !event.restart) {
    return `message.upsert:${event.message.id}`;
  }
  return undefined;
}

/** Derive honest delivery tier for fanout diagnostic receipts. */
export function resolveDeliveryTier(
  fullRecipients: number,
  headRecipients: number,
): "full" | "head" | undefined {
  if (fullRecipients > 0) return "full";
  if (headRecipients > 0) return "head";
  return undefined;
}

/** Methods that submit a new prompt from a browser connection or outbox. */
export function isPromptAdmissionMethod(method: string): boolean {
  return method === "session.prompt" ||
    method === "session.outbox.enqueue" ||
    method === "session.outbox.retry";
}

/** Methods that submit a prompt OR resume a blocked response (permission, question, form). */
export function isPromptContinuationMethod(method: string): boolean {
  return isPromptAdmissionMethod(method) ||
    method === "permission.reply" ||
    method === "question.reply" ||
    method === "form.reply";
}

/** Extract the message identity associated with a content operation, if any. */
export function contentEventMessageID(event: ContentOp): string | undefined {
  if (event.op === "message.upsert") return event.message.id;
  if ("messageID" in event && typeof event.messageID === "string") {
    return event.messageID;
  }
  return undefined;
}

/** Return the newest message ID referenced in a transcript delta, if any. */
export function lastDeltaMessageID(
  events: readonly { event: ContentOp }[],
): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const messageID = contentEventMessageID(events[i].event);
    if (messageID !== undefined) return messageID;
  }
  return undefined;
}

/** Whether a content operation canonically settles a turn:
 * - `message.upsert` with `role === "context"` and `runStatus.state === "done" | "failed"`, or
 * - `session.error` carrying an actual failure (`error` or `errorState`, never a cleared-diagnostic frame).
 * Intermediate tool-calls assistant messages are never canonical turn settlement. */
export function isTurnSettlementContentOp(event: ContentOp): boolean {
  if (event.op === "session.error") {
    return Boolean(event.error) || event.errorState !== undefined;
  }
  if (event.op === "message.upsert" && event.message.role === "context") {
    const state = event.message.runStatus?.state;
    return state === "done" || state === "failed";
  }
  return false;
}

/** Whether an armed window should retire on an index `busy|retry -> idle`
 * transition (or deletion). Keeps the window armed while a newer queued prompt
 * is still waiting (in-window or in PromptLedger) or before response activity. */
export function shouldRetireArmedWindowOnIdle(
  window: Readonly<
    Pick<
      PromptResponseWindow,
      | "pendingPromptIDs"
      | "queuedTurns"
      | "hasResponseActivity"
      | "continuationOnly"
    >
  >,
  metadata?: Pick<IndexMetadata, "status" | "deleted">,
  hasPendingLedgerPrompt = false,
): boolean {
  if (metadata?.deleted) return true;
  if (metadata?.status !== "idle") return false;
  if (
    hasPendingLedgerPrompt ||
    window.pendingPromptIDs.size > 0 ||
    window.queuedTurns > 0
  ) return false;
  return window.hasResponseActivity || window.continuationOnly;
}

/** Fallback settlement for minimal harnesses that report `status === "idle"`
 * without `context` `runStatus` or `busy -> idle` index transitions. Never
 * triggers while running/retrying or on tool-calling assistant steps. */
export function isFallbackTerminalAssistantOp(
  event: ContentOp,
  sessionStatus?: SessionRunState,
): boolean {
  if (sessionStatus !== "idle" || event.op !== "message.upsert") return false;
  const { message } = event;
  if (message.role !== "assistant" || !isAssistantTerminal(message)) {
    return false;
  }
  const runState = message.runStatus?.state;
  if (runState === "running" || runState === "retrying") return false;
  if (message.parts.some((part) => part.kind === "tool")) return false;
  return true;
}

/** Settlement event time, preferring run status over message creation. */
export function settlementEventTimestamp(event: ContentOp): number | undefined {
  if (event.op !== "message.upsert" || event.message.role === "user") {
    return undefined;
  }
  const runAt = event.message.runStatus?.at;
  if (typeof runAt === "number" && Number.isFinite(runAt) && runAt > 0) {
    return runAt;
  }
  const created = event.message.time.created;
  if (typeof created === "number" && Number.isFinite(created) && created > 0) {
    return created;
  }
  return undefined;
}

/** Attribute settlement before changing any pending-turn or activity state. */
export function classifySettlementAgainstWindow(
  window: Readonly<
    Pick<
      PromptResponseWindow,
      "turnArmedAt" | "knownPromptIDs" | "settledTurnIDs" | "queuedTurns"
    >
  >,
  event: ContentOp,
): SettlementClassification {
  if (event.op === "session.error") return "unattributed";
  const turnID = event.op === "message.upsert" && event.message.role !== "user"
    ? event.message.runStatus?.turnID
    : undefined;
  if (turnID !== undefined && window.settledTurnIDs.has(turnID)) {
    return "ignore-historical";
  }
  if (turnID !== undefined && window.knownPromptIDs.has(turnID)) {
    return "match";
  }
  if (turnID !== undefined && window.queuedTurns > 0) {
    return "prior-active-turn";
  }
  const at = settlementEventTimestamp(event);
  if (at !== undefined && at < window.turnArmedAt) {
    return "ignore-historical";
  }
  if (
    turnID !== undefined &&
    window.knownPromptIDs.size > 0 &&
    !window.knownPromptIDs.has(turnID)
  ) {
    return "ignore-foreign";
  }
  return "unattributed";
}

/** Fence settled/foreign assistant replays without rejecting in-progress
 * continuation messages merely because they were created before the arm. */
export function isHistoricalOrForeignAssistantOp(
  window: Readonly<
    Pick<
      PromptResponseWindow,
      | "turnArmedAt"
      | "knownPromptIDs"
      | "settledTurnIDs"
      | "queuedTurns"
      | "continuationOnly"
    >
  >,
  event: ContentOp,
): boolean {
  if (event.op !== "message.upsert" || event.message.role !== "assistant") {
    return false;
  }
  const replyTo = event.message.replyTo;
  if (replyTo !== undefined && window.settledTurnIDs.has(replyTo)) return true;
  if (replyTo !== undefined && window.knownPromptIDs.has(replyTo)) return false;
  const completed = event.message.time.completed;
  if (
    typeof completed === "number" && Number.isFinite(completed) &&
    completed > 0 && completed < window.turnArmedAt
  ) {
    return true;
  }
  return replyTo !== undefined && window.knownPromptIDs.size > 0 &&
    !window.knownPromptIDs.has(replyTo) && window.queuedTurns === 0 &&
    !window.continuationOnly;
}

/** Explain head downgrades or the window's reaction using bounded scalars. */
export function formatContentDeliveryReason(input: {
  headRecipients: number;
  headReasons: readonly ("unarmed" | "gap-unbridgeable" | "outbox-overflow")[];
  lastRetireReason?: ArmedWindowRetireReason;
  observation: ContentObservationOutcome;
}): string | undefined {
  if (input.headRecipients > 0) {
    return [...new Set(input.headReasons)].map((reason) => {
      if (reason === "unarmed") {
        return input.lastRetireReason
          ? `unarmed:retired(${input.lastRetireReason})`
          : "unarmed";
      }
      return `armed:${reason}`;
    }).join(",");
  }
  switch (input.observation.action) {
    case "retired":
      return `window-retired:${input.observation.reason}`;
    case "scheduled-retire":
      return `window-retire-scheduled:${input.observation.reason}`;
    case "ignored-historical-settlement":
      return "settlement-ignored:historical";
    case "ignored-foreign-settlement":
      return "settlement-ignored:foreign-turn";
    case "ignored-historical-assistant":
      return "assistant-ignored:historical";
    case "consumed-prior-turn":
      return "prior-turn-consumed";
    case "none":
      return undefined;
  }
}

/** Whether an armed session requires holding a native replay subscription lease. */
export function shouldHoldArmedSubscription(armed: boolean): boolean {
  return armed;
}

/** Whether a reconnecting client with `fromClock` missed part of a recently
 * settled prompted response and should still receive a full `transcript.resume`
 * delta instead of downgrading to `head-miss`. */
export function shouldResumeSettledResponse(
  watermark: SettledResponseWatermark | undefined,
  fromClock: ContentClock | undefined,
  now: number,
  ttlMs = DEFAULT_SETTLED_WATERMARK_TTL_MS,
): boolean {
  if (!watermark || now - watermark.settledAt > ttlMs) return false;
  if (!fromClock) return false;
  if (!watermark.clock) return true;
  if (fromClock.epoch !== watermark.clock.epoch) return true;
  return fromClock.seq < watermark.clock.seq;
}

/** Verify and extract the exact contiguous missed events `(afterClock.seq + 1 .. beforeClock.seq - 1)`
 * needed to bridge a connection that previously received `content.head` before
 * resuming full `content` delivery. Returns `undefined` when the gap cannot be
 * covered contiguously (caller must keep that connection on `content.head`). */
export function selectGapBridgeEvents(input: {
  lastFullClock: ContentClock | undefined;
  currentClock: ContentClock | undefined;
  candidates: readonly ClockedContent[] | undefined;
}): ClockedContent[] | undefined {
  const { lastFullClock, currentClock, candidates } = input;
  if (!lastFullClock || !currentClock) return undefined;
  if (lastFullClock.epoch !== currentClock.epoch) return undefined;
  if (currentClock.seq <= lastFullClock.seq + 1) return [];
  if (!candidates || !candidates.length) return undefined;

  const expectedStart = lastFullClock.seq + 1;
  const expectedEnd = currentClock.seq - 1;
  const result: ClockedContent[] = [];
  let nextSeq = expectedStart;
  for (const item of candidates) {
    if (item.clock.epoch !== currentClock.epoch) continue;
    if (item.clock.seq < nextSeq) continue;
    if (item.clock.seq > expectedEnd) break;
    if (item.clock.seq !== nextSeq) return undefined;
    if (item.event.op === "stream.reconcile") return undefined;
    result.push(item);
    nextSeq++;
  }
  return nextSeq === expectedEnd + 1 ? result : undefined;
}

export interface SessionContentJournalOptions {
  maxOps?: number;
  maxBytes?: number;
  maxSessions?: number;
  maxTotalBytes?: number;
}

/** Bounded cross-session journal of recent clocked content events used to bridge
 * omitted `content.head` gaps contiguously when an unselected session is armed.
 * Enforces both per-session (ops/bytes) and global (sessions/total-bytes) caps
 * with LRU eviction across sessions. */
export class SessionContentJournal {
  readonly #sessions = new Map<
    string,
    {
      epoch: string;
      items: { frame: ClockedContent; bytes: number }[];
      bytes: number;
    }
  >();
  readonly #maxOps: number;
  readonly #maxBytes: number;
  readonly #maxSessions: number;
  readonly #maxTotalBytes: number;
  #totalBytes = 0;

  constructor(options: SessionContentJournalOptions = {}) {
    this.#maxOps = options.maxOps ?? DEFAULT_JOURNAL_MAX_OPS;
    this.#maxBytes = options.maxBytes ?? DEFAULT_JOURNAL_MAX_BYTES;
    this.#maxSessions = options.maxSessions ?? DEFAULT_JOURNAL_MAX_SESSIONS;
    this.#maxTotalBytes = options.maxTotalBytes ??
      Math.max(this.#maxBytes, DEFAULT_JOURNAL_MAX_TOTAL_BYTES);
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  record(sessionID: string, clock: ContentClock, event: ContentOp): void {
    if (event.op === "stream.reconcile") {
      this.clear(sessionID);
      return;
    }
    let entry = this.#sessions.get(sessionID);
    if (!entry || entry.epoch !== clock.epoch) {
      if (entry) this.#totalBytes -= entry.bytes;
      entry = { epoch: clock.epoch, items: [], bytes: 0 };
      this.#sessions.delete(sessionID);
      this.#sessions.set(sessionID, entry);
    } else {
      // Refresh LRU recency.
      this.#sessions.delete(sessionID);
      this.#sessions.set(sessionID, entry);
    }
    const last = entry.items.at(-1);
    if (last && clock.seq <= last.frame.clock.seq) return;
    const frame: ClockedContent = { clock: { ...clock }, event };
    const bytes = journalEncoder.encode(JSON.stringify(frame)).byteLength;
    const byteCap = Math.min(this.#maxBytes, this.#maxTotalBytes);
    if (bytes > byteCap) {
      this.#totalBytes -= entry.bytes;
      this.#sessions.delete(sessionID);
      return;
    }
    entry.items.push({ frame, bytes });
    entry.bytes += bytes;
    this.#totalBytes += bytes;
    while (
      entry.items.length > this.#maxOps || entry.bytes > byteCap
    ) {
      const dropped = entry.items.shift()!;
      entry.bytes -= dropped.bytes;
      this.#totalBytes -= dropped.bytes;
    }
    this.#evictGlobal(sessionID);
  }

  sliceContiguous(
    sessionID: string,
    afterClock: ContentClock,
    beforeClock: ContentClock,
  ): ClockedContent[] | undefined {
    const entry = this.#sessions.get(sessionID);
    if (entry) {
      this.#sessions.delete(sessionID);
      this.#sessions.set(sessionID, entry);
    }
    return selectGapBridgeEvents({
      lastFullClock: afterClock,
      currentClock: beforeClock,
      candidates: entry?.items.map((item) => item.frame),
    });
  }

  clear(sessionID?: string): void {
    if (sessionID === undefined) {
      this.#sessions.clear();
      this.#totalBytes = 0;
      return;
    }
    const existing = this.#sessions.get(sessionID);
    if (!existing) return;
    this.#totalBytes -= existing.bytes;
    this.#sessions.delete(sessionID);
  }

  #evictGlobal(activeSessionID: string): void {
    while (
      this.#sessions.size > this.#maxSessions ||
      this.#totalBytes > this.#maxTotalBytes
    ) {
      let victimKey: string | undefined;
      for (const key of this.#sessions.keys()) {
        if (key !== activeSessionID) {
          victimKey = key;
          break;
        }
      }
      if (victimKey !== undefined) {
        this.clear(victimKey);
        continue;
      }
      // Only the active session remains and still exceeds totalBytes: trim its oldest frames.
      const active = this.#sessions.get(activeSessionID);
      if (!active || !active.items.length) break;
      const dropped = active.items.shift()!;
      active.bytes -= dropped.bytes;
      this.#totalBytes -= dropped.bytes;
      if (!active.items.length) this.#sessions.delete(activeSessionID);
    }
  }
}

/** Evict stale cached collapsed tool details when live events replace, restart,
 * remove, or revert messages/parts. Run BEFORE `collapseLiveContentEvent` so
 * freshly collapsed tools are re-populated while non-collapsed updates clear old data. */
export function invalidateStaleCollapsedParts(
  sessionID: string,
  event: ContentOp,
  cache?: CollapsedPartSink,
): void {
  if (!cache) return;
  if (event.op === "part.remove") {
    cache.deletePart?.(sessionID, event.messageID, event.partID);
    return;
  }
  if (event.op === "message.remove") {
    cache.deleteMessage?.(sessionID, event.messageID);
    return;
  }
  if (
    event.op === "session.revert" || event.op === "session.revert.committed"
  ) {
    cache.deleteSession?.(sessionID);
    return;
  }
  if (event.op === "part.upsert") {
    if (event.part.kind === "tool" && !event.part.call.collapsed) {
      cache.deletePart?.(sessionID, event.messageID, event.part.id);
    }
    return;
  }
  if (event.op === "message.upsert") {
    if (event.restart) {
      cache.deleteMessage?.(sessionID, event.message.id);
      return;
    }
    for (const part of event.message.parts) {
      if (part.kind === "tool" && !part.call.collapsed) {
        cache.deletePart?.(sessionID, event.message.id, part.id);
      }
    }
  }
}

/** Collapse bulky completed tool calls in a live content event and retain the
 * original full part in `cache` so `session.part` expands it lazily without I/O. */
export function collapseLiveContentEvent(
  sessionID: string,
  event: ContentOp,
  cache?: CollapsedPartSink,
  thresholdBytes?: number,
): ContentOp {
  if (event.op === "message.upsert") {
    const collapsed = collapseMessageTools(event.message, {
      thresholdBytes,
      onCollapsed: cache
        ? (messageID, part) => cache.set(sessionID, messageID, part)
        : undefined,
    });
    return collapsed === event.message
      ? event
      : { ...event, message: collapsed };
  }
  if (event.op === "part.upsert" && event.part.kind === "tool") {
    const collapsed = collapseToolCall(event.part.call, thresholdBytes);
    if (collapsed === event.part.call) return event;
    cache?.set(sessionID, event.messageID, event.part);
    return {
      ...event,
      part: { ...event.part, call: collapsed },
    };
  }
  return event;
}

/** Collapse bridged gap events in causal order while preserving
 * `CollapsedPartCache` invalidation semantics: each bridged event invalidates
 * stale cache entries before collapsing, and the triggering live event's
 * invalidation (plus re-collapsing if bulky) is re-applied afterward so an
 * older bridged upsert can never resurrect a part removed or replaced by the
 * live event. */
export function collapseBridgedContentEvents(
  sessionID: string,
  bridged: readonly ClockedContent[],
  liveEvent: ContentOp,
  cache?: CollapsedPartSink,
): ClockedContent[] {
  const collapsed = bridged.map((missed) => {
    invalidateStaleCollapsedParts(sessionID, missed.event, cache);
    const next = collapseLiveContentEvent(sessionID, missed.event, cache);
    return next === missed.event ? missed : { ...missed, event: next };
  });
  invalidateStaleCollapsedParts(sessionID, liveEvent, cache);
  collapseLiveContentEvent(sessionID, liveEvent, cache);
  return collapsed;
}

/** Pure delivery classification enforcing strict clock contiguity:
 * whenever a session is selected OR armed for a prompted response, EVERY
 * clocked ContentOp returns `"full"` so the client never sees an interleaved
 * `"head"` clock gap. Untouched background sessions stay on `"head"`. */
export function classifyContentDelivery(input: {
  sessionID: string;
  selectedSessionID: string | undefined;
  armed: boolean;
  event: ContentOp;
}): ContentDeliveryTier {
  if (isAttentionOp(input.event)) return "full";
  if (input.sessionID === input.selectedSessionID) return "full";
  if (input.armed) return "full";
  return "head";
}

/** Decide how a server answers a `subscribe` with `from`.
 * - Legacy clients (`!contentHead`), the selected session, or an armed
 *   prompted-response session receive an immediate `transcript.resume` with any
 *   available delta (preserving instant zero-read reload/reconnect).
 * - Unselected background sessions on `contentHead` clients never flood
 *   `outbox.immediate()` with missed delta bodies: empty deltas stay zero-read
 *   via a coalesced resume, non-empty deltas downgrade to a coalesced miss plus
 *   a `content.head` watermark, and replay misses send a coalesced miss. */
export function classifyResumeDelivery(input: {
  sessionID: string;
  selectedSessionID: string | undefined;
  contentHead: boolean;
  armed: boolean;
  delta: TranscriptDelta | undefined;
}): ResumeDeliveryDecision {
  if (
    !input.contentHead ||
    input.sessionID === input.selectedSessionID ||
    input.armed
  ) {
    return { kind: "resume", delta: input.delta, urgent: true };
  }
  if (input.delta && input.delta.events.length > 0) {
    const messageID = lastDeltaMessageID(input.delta.events);
    return {
      kind: "head-miss",
      clock: input.delta.clock,
      ...(messageID !== undefined ? { messageID } : {}),
      urgent: false,
    };
  }
  return { kind: "resume", delta: input.delta, urgent: false };
}

/** Server-scoped registry of sessions armed for full background turn delivery.
 * Survives WS reconnects, multi-tab connections, and glance-back selection
 * switches; retires only on true turn settlement, session deletion, or idle TTL. */
export class PromptResponseRegistry {
  readonly #windows = new Map<string, PromptResponseWindow>();
  readonly #settledWatermarks = new Map<string, SettledResponseWatermark>();
  readonly #retireReasons = new Map<string, ArmedWindowRetireReason>();
  readonly #settledTurnIDs = new Map<string, Set<string>>();
  readonly #ttlMs: number;
  readonly #settledWatermarkTtlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #scheduleRetireFn: (run: () => void) => void;
  readonly #hasPendingPrompt?: (sessionID: string) => boolean;
  readonly #isSessionBusy?: (sessionID: string) => boolean;
  readonly #onRetire?: PromptResponseRegistryOptions["onRetire"];

  constructor(options: PromptResponseRegistryOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_ARMED_TTL_MS;
    this.#settledWatermarkTtlMs = options.settledWatermarkTtlMs ??
      DEFAULT_SETTLED_WATERMARK_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ARMED_SESSIONS;
    this.#now = options.now ?? Date.now;
    this.#scheduleRetireFn = options.scheduleRetire ?? queueMicrotask;
    this.#hasPendingPrompt = options.hasPendingPrompt;
    this.#isSessionBusy = options.isSessionBusy;
    this.#onRetire = options.onRetire;
  }

  get size(): number {
    this.pruneExpired();
    return this.#windows.size;
  }

  arm(sessionID: string, options: ArmPromptOptions = {}): void {
    const now = this.#now();
    this.pruneExpired(now);
    const existing = this.#windows.get(sessionID);
    const { promptMessageID, intentKey, continuation, sessionBusy } = options;
    this.#retireReasons.delete(sessionID);

    if (
      existing &&
      ((intentKey !== undefined && existing.seenIntentKeys.has(intentKey)) ||
        (promptMessageID !== undefined &&
          existing.knownPromptIDs.has(promptMessageID)))
    ) {
      existing.armedAt = now;
      existing.retiring = false;
      if (intentKey !== undefined) existing.seenIntentKeys.add(intentKey);
      if (
        promptMessageID !== undefined &&
        !existing.knownPromptIDs.has(promptMessageID)
      ) {
        existing.knownPromptIDs.add(promptMessageID);
        if (
          !continuation &&
          !existing.observedAssistantTurnIDs.has(promptMessageID) &&
          !existing.settledTurnIDs.has(promptMessageID)
        ) {
          existing.pendingPromptIDs.add(promptMessageID);
          existing.continuationOnly = false;
        }
      }
      this.#touch(sessionID, existing);
      return;
    }

    if (continuation) {
      if (!existing) {
        const created: PromptResponseWindow = {
          sessionID,
          armedAt: now,
          turnArmedAt: now,
          armGeneration: 1,
          pendingPromptIDs: new Set(),
          knownPromptIDs: new Set(),
          settledTurnIDs: new Set(this.#settledTurnIDs.get(sessionID)),
          seenIntentKeys: new Set(intentKey ? [intentKey] : []),
          observedUserMessageIDs: new Set(),
          observedAssistantTurnIDs: new Set(),
          queuedTurns: 0,
          hasResponseActivity: false,
          continuationOnly: true,
          observedBusy: sessionBusy === true,
          retiring: false,
        };
        this.#windows.set(sessionID, created);
      } else {
        existing.armedAt = now;
        existing.armGeneration++;
        existing.retiring = false;
        if (intentKey !== undefined) existing.seenIntentKeys.add(intentKey);
        if (sessionBusy) existing.observedBusy = true;
        if (
          existing.pendingPromptIDs.size === 0 &&
          existing.queuedTurns === 0 &&
          !existing.hasResponseActivity
        ) {
          existing.continuationOnly = true;
        }
        this.#touch(sessionID, existing);
      }
      this.#evictOverflow();
      return;
    }

    if (promptMessageID !== undefined) {
      this.#settledTurnIDs.get(sessionID)?.delete(promptMessageID);
      existing?.settledTurnIDs.delete(promptMessageID);
    }
    if (!existing) {
      const behindActive = sessionBusy === true;
      const created: PromptResponseWindow = {
        sessionID,
        armedAt: now,
        turnArmedAt: now,
        armGeneration: 1,
        pendingPromptIDs: new Set(promptMessageID ? [promptMessageID] : []),
        knownPromptIDs: new Set(promptMessageID ? [promptMessageID] : []),
        settledTurnIDs: new Set(this.#settledTurnIDs.get(sessionID)),
        seenIntentKeys: new Set(intentKey ? [intentKey] : []),
        observedUserMessageIDs: new Set(),
        observedAssistantTurnIDs: new Set(),
        queuedTurns: behindActive ? 1 : 0,
        hasResponseActivity: false,
        continuationOnly: false,
        observedBusy: behindActive,
        retiring: false,
      };
      this.#windows.set(sessionID, created);
    } else {
      const behindActive = sessionBusy === true ||
        existing.hasResponseActivity ||
        existing.observedBusy ||
        existing.pendingPromptIDs.size > 0 ||
        existing.queuedTurns > 0;
      existing.armedAt = now;
      existing.turnArmedAt = Math.max(existing.turnArmedAt, now);
      existing.armGeneration++;
      existing.retiring = false;
      existing.continuationOnly = false;
      if (intentKey !== undefined) existing.seenIntentKeys.add(intentKey);
      if (promptMessageID !== undefined) {
        existing.pendingPromptIDs.add(promptMessageID);
        existing.knownPromptIDs.add(promptMessageID);
      }
      if (behindActive) existing.queuedTurns++;
      if (sessionBusy) existing.observedBusy = true;
      this.#touch(sessionID, existing);
    }
    this.#evictOverflow();
  }

  isArmed(sessionID: string): boolean {
    const window = this.#windows.get(sessionID);
    if (!window) return false;
    const now = this.#now();
    if (this.#isExpired(window, now)) {
      this.#retireNow(sessionID, false, "ttl-expired");
      return false;
    }
    return true;
  }

  shouldResumeAfterSettlement(
    sessionID: string,
    fromClock?: ContentClock,
  ): boolean {
    const now = this.#now();
    const watermark = this.#settledWatermarks.get(sessionID);
    if (!watermark) return false;
    if (now - watermark.settledAt > this.#settledWatermarkTtlMs) {
      this.#settledWatermarks.delete(sessionID);
      return false;
    }
    return shouldResumeSettledResponse(
      watermark,
      fromClock,
      now,
      this.#settledWatermarkTtlMs,
    );
  }

  settledWatermark(sessionID: string): SettledResponseWatermark | undefined {
    const watermark = this.#settledWatermarks.get(sessionID);
    if (!watermark) return undefined;
    if (this.#now() - watermark.settledAt > this.#settledWatermarkTtlMs) {
      this.#settledWatermarks.delete(sessionID);
      return undefined;
    }
    return watermark;
  }

  window(sessionID: string): Readonly<PromptResponseWindow> | undefined {
    return this.isArmed(sessionID) ? this.#windows.get(sessionID) : undefined;
  }

  lastRetireReason(sessionID: string): ArmedWindowRetireReason | undefined {
    return this.#retireReasons.get(sessionID);
  }

  disarm(sessionID: string): void {
    this.#settledWatermarks.delete(sessionID);
    this.#settledTurnIDs.delete(sessionID);
    this.#retireNow(sessionID, false, "disarmed");
  }

  clear(): void {
    const ids = [...this.#windows.keys()];
    for (const id of ids) this.#retireNow(id, false, "cleared");
    this.#settledWatermarks.clear();
    this.#settledTurnIDs.clear();
    this.#retireReasons.clear();
  }

  pruneExpired(now = this.#now()): void {
    for (const [id, window] of [...this.#windows]) {
      if (this.#isExpired(window, now)) {
        this.#retireNow(id, false, "ttl-expired");
      }
    }
    for (const [id, watermark] of [...this.#settledWatermarks]) {
      if (now - watermark.settledAt > this.#settledWatermarkTtlMs) {
        this.#settledWatermarks.delete(id);
      }
    }
  }

  observeContent(
    sessionID: string,
    event: ContentOp,
    sessionStatus?: SessionRunState,
    clock?: ContentClock,
  ): ContentObservationOutcome {
    const window = this.#windows.get(sessionID);
    if (!window) return { action: "none" };
    const now = this.#now();
    if (this.#isExpired(window, now)) {
      this.#retireNow(sessionID, false, "ttl-expired");
      return { action: "retired", reason: "ttl-expired" };
    }
    window.armedAt = now;
    if (clock) window.lastClock = { ...clock };

    if (event.op === "message.upsert") {
      if (event.message.role === "user") {
        if (!event.message.inbox) {
          window.observedUserMessageIDs.add(event.message.id);
        }
        return { action: "none" };
      }
      if (event.message.role === "assistant") {
        if (isHistoricalOrForeignAssistantOp(window, event)) {
          return { action: "ignored-historical-assistant" };
        }
        window.hasResponseActivity = true;
        window.continuationOnly = false;
        const replyTo = event.message.replyTo;
        if (replyTo !== undefined) {
          if (window.pendingPromptIDs.has(replyTo)) {
            window.pendingPromptIDs.delete(replyTo);
            if (
              window.queuedTurns > 0 &&
              window.observedAssistantTurnIDs.size > 0 &&
              !window.observedAssistantTurnIDs.has(replyTo)
            ) {
              window.queuedTurns--;
            }
          }
          window.observedAssistantTurnIDs.add(replyTo);
        } else if (
          window.queuedTurns === 0 && window.pendingPromptIDs.size === 1
        ) {
          window.pendingPromptIDs.clear();
        }

        if (isFallbackTerminalAssistantOp(event, sessionStatus)) {
          const foreignAssistant = replyTo !== undefined &&
            window.knownPromptIDs.size > 0 &&
            !window.knownPromptIDs.has(replyTo);
          if (foreignAssistant) {
            if (window.queuedTurns > 0) {
              this.#recordSettledTurnID(sessionID, window, replyTo);
              this.#consumeCompletedPriorTurn(window, true);
              return { action: "consumed-prior-turn" };
            }
            return { action: "none" };
          }
          if (
            !this.#hasPendingPrompt?.(sessionID) &&
            window.pendingPromptIDs.size === 0 &&
            window.queuedTurns === 0
          ) {
            this.#scheduleRetire(
              sessionID,
              window,
              "fallback-terminal-assistant",
            );
            return {
              action: "scheduled-retire",
              reason: "fallback-terminal-assistant",
            };
          } else {
            if (replyTo !== undefined) {
              this.#recordSettledTurnID(sessionID, window, replyTo);
            }
            this.#consumeCompletedPriorTurn(window, false);
            return { action: "consumed-prior-turn" };
          }
        }
        return { action: "none" };
      }
    }

    if (
      event.op === "part.upsert" ||
      event.op === "part.blocks" ||
      event.op === "message.clock"
    ) {
      if (
        !window.observedUserMessageIDs.has(event.messageID) &&
        !window.pendingPromptIDs.has(event.messageID)
      ) {
        window.hasResponseActivity = true;
        window.continuationOnly = false;
      }
      return { action: "none" };
    }

    if (isTurnSettlementContentOp(event)) {
      const classification = classifySettlementAgainstWindow(window, event);
      if (classification === "ignore-historical") {
        return { action: "ignored-historical-settlement" };
      }
      if (classification === "ignore-foreign") {
        return { action: "ignored-foreign-settlement" };
      }
      const turnID = event.op === "message.upsert" &&
          event.message.role !== "user"
        ? event.message.runStatus?.turnID
        : undefined;
      if (turnID !== undefined) {
        this.#recordSettledTurnID(sessionID, window, turnID);
      }
      const foreignTurnID = classification === "prior-active-turn";

      if (
        classification === "match" && turnID !== undefined &&
        window.pendingPromptIDs.has(turnID)
      ) {
        window.pendingPromptIDs.delete(turnID);
      } else if (
        classification === "unattributed" &&
        (window.hasResponseActivity || event.op === "session.error") &&
        window.pendingPromptIDs.size > window.queuedTurns
      ) {
        this.#popOldestPendingPrompt(window);
      }

      if (
        foreignTurnID ||
        this.#hasPendingPrompt?.(sessionID) ||
        window.pendingPromptIDs.size > 0 ||
        window.queuedTurns > 0
      ) {
        this.#consumeCompletedPriorTurn(window, foreignTurnID);
        return { action: "consumed-prior-turn" };
      }

      this.#retireNow(
        sessionID,
        true,
        "turn-settlement",
        clock ?? window.lastClock,
      );
      return { action: "retired", reason: "turn-settlement" };
    }
    return { action: "none" };
  }

  observeIndex(
    entry: Pick<IndexMetadata, "id" | "status" | "deleted">,
    previous?: Pick<IndexMetadata, "status" | "deleted">,
  ): void {
    const window = this.#windows.get(entry.id);
    if (entry.deleted) {
      this.#settledWatermarks.delete(entry.id);
      this.#settledTurnIDs.delete(entry.id);
      if (window) this.#retireNow(entry.id, false, "session-deleted");
      return;
    }
    if (!window) return;
    if (entry.status === "busy" || entry.status === "retry") {
      window.observedBusy = true;
      window.retiring = false;
      window.armedAt = this.#now();
      return;
    }
    if (entry.status !== "idle") return;

    const transitionedFromActive = previous?.status === "busy" ||
      previous?.status === "retry" ||
      window.observedBusy;
    if (!transitionedFromActive) return;

    const ledgerPending = this.#hasPendingPrompt?.(entry.id) === true;
    if (
      ledgerPending || window.pendingPromptIDs.size > 0 ||
      window.queuedTurns > 0
    ) {
      if (window.hasResponseActivity || window.observedBusy) {
        this.#consumeCompletedPriorTurn(window, false);
      }
      return;
    }

    if (shouldRetireArmedWindowOnIdle(window, entry, ledgerPending)) {
      this.#scheduleRetire(entry.id, window, "index-idle");
    }
  }

  #isExpired(window: PromptResponseWindow, now: number): boolean {
    if (
      this.#isSessionBusy?.(window.sessionID) ||
      this.#hasPendingPrompt?.(window.sessionID)
    ) {
      window.armedAt = now;
      return false;
    }
    return now - window.armedAt > this.#ttlMs;
  }

  #consumeCompletedPriorTurn(
    window: PromptResponseWindow,
    foreignTurnID: boolean,
  ): void {
    if (
      !foreignTurnID &&
      window.hasResponseActivity &&
      window.pendingPromptIDs.size > window.queuedTurns
    ) {
      this.#popOldestPendingPrompt(window);
    }
    if (window.queuedTurns > 0) window.queuedTurns--;
    window.hasResponseActivity = false;
    window.observedBusy = false;
    window.retiring = false;
  }

  #popOldestPendingPrompt(window: PromptResponseWindow): void {
    const oldest = window.pendingPromptIDs.values().next().value;
    if (oldest !== undefined) window.pendingPromptIDs.delete(oldest);
  }

  #addBoundedID(set: Set<string>, id: string): void {
    set.delete(id);
    set.add(id);
    while (set.size > MAX_SETTLED_TURN_IDS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  #recordSettledTurnID(
    sessionID: string,
    window: PromptResponseWindow,
    turnID: string,
  ): void {
    this.#addBoundedID(window.settledTurnIDs, turnID);
    const ids = this.#settledTurnIDs.get(sessionID) ?? new Set<string>();
    this.#addBoundedID(ids, turnID);
    this.#settledTurnIDs.delete(sessionID);
    this.#settledTurnIDs.set(sessionID, ids);
    while (this.#settledTurnIDs.size > this.#maxEntries) {
      const oldest = this.#settledTurnIDs.keys().next().value;
      if (oldest === undefined) break;
      this.#settledTurnIDs.delete(oldest);
    }
  }

  #recordRetireReason(
    sessionID: string,
    reason: ArmedWindowRetireReason,
  ): void {
    this.#retireReasons.delete(sessionID);
    this.#retireReasons.set(sessionID, reason);
    while (this.#retireReasons.size > this.#maxEntries) {
      const oldest = this.#retireReasons.keys().next().value;
      if (oldest === undefined) break;
      this.#retireReasons.delete(oldest);
    }
  }

  #recordSettledWatermark(
    sessionID: string,
    clock?: ContentClock,
  ): void {
    this.#settledWatermarks.delete(sessionID);
    this.#settledWatermarks.set(sessionID, {
      sessionID,
      settledAt: this.#now(),
      ...(clock ? { clock: { ...clock } } : {}),
    });
    while (this.#settledWatermarks.size > this.#maxEntries) {
      const oldest = this.#settledWatermarks.keys().next().value;
      if (oldest === undefined) break;
      this.#settledWatermarks.delete(oldest);
    }
  }

  #retireNow(
    sessionID: string,
    settled: boolean,
    reason: ArmedWindowRetireReason,
    clock?: ContentClock,
  ): void {
    const window = this.#windows.get(sessionID);
    if (!window) return;
    this.#windows.delete(sessionID);
    this.#recordRetireReason(sessionID, reason);
    if (settled) {
      this.#recordSettledWatermark(sessionID, clock ?? window.lastClock);
    }
    this.#onRetire?.(sessionID, settled, reason);
  }

  #scheduleRetire(
    sessionID: string,
    window: PromptResponseWindow,
    reason: ArmedWindowRetireReason,
  ): void {
    if (window.retiring) return;
    window.retiring = true;
    const generation = window.armGeneration;
    this.#scheduleRetireFn(() => {
      const current = this.#windows.get(sessionID);
      if (
        !current || current !== window ||
        current.armGeneration !== generation ||
        !current.retiring
      ) return;
      if (
        this.#hasPendingPrompt?.(sessionID) ||
        current.pendingPromptIDs.size > 0 ||
        current.queuedTurns > 0
      ) {
        current.retiring = false;
        return;
      }
      this.#retireNow(sessionID, true, reason, current.lastClock);
    });
  }

  #touch(sessionID: string, window: PromptResponseWindow): void {
    this.#windows.delete(sessionID);
    this.#windows.set(sessionID, window);
  }

  #evictOverflow(): void {
    while (this.#windows.size > this.#maxEntries) {
      const oldest = this.#windows.keys().next().value;
      if (oldest === undefined) break;
      this.#retireNow(oldest, false, "evicted");
    }
  }
}

/** 3-tier transcript delivery policy backed by a `PromptResponseRegistry`:
 * 1. "live": selected session + attention ops always receive full content frames.
 * 2. "armed-response": after a prompt or continuation (permission/question/form
 *    reply), deliver the ENTIRE turn response with strict clock contiguity until
 *    true turn settlement, surviving glance-back selection switches.
 * 3. "metadata": untouched background sessions without an armed window receive
 *    coalesced `content.head` metadata watermarks instead of full bodies. */
export class BackgroundContentPolicy {
  readonly #registry: PromptResponseRegistry;
  #selected: string | undefined;

  constructor(registry: PromptResponseRegistry = new PromptResponseRegistry()) {
    this.#registry = registry;
  }

  notePromptSent(
    sessionID: string,
    promptMessageID?: string,
    options?: Omit<ArmPromptOptions, "promptMessageID">,
  ): void {
    this.#registry.arm(sessionID, { ...options, promptMessageID });
  }

  noteContinuation(
    sessionID: string,
    options?: Omit<ArmPromptOptions, "continuation">,
  ): void {
    this.#registry.arm(sessionID, { ...options, continuation: true });
  }

  /** Track current selection without disarming armed windows (glance-back safe). */
  noteSelection(selectedSessionID: string | undefined): void {
    this.#selected = selectedSessionID;
  }

  noteUnsubscribe(_sessionID: string): void {
    // Armed windows are turn-scoped and survive temporary socket unsubscribe/reconnect.
  }

  noteIndexStatus(
    entry: Pick<IndexMetadata, "id" | "status" | "deleted">,
    previous?: Pick<IndexMetadata, "status" | "deleted">,
  ): void {
    this.#registry.observeIndex(entry, previous);
  }

  isArmed(sessionID: string): boolean {
    return this.#registry.isArmed(sessionID);
  }

  clear(): void {
    this.#registry.clear();
    this.#selected = undefined;
  }

  get selected(): string | undefined {
    return this.#selected;
  }

  classify(
    sessionID: string,
    selectedSessionID: string | undefined,
    event: ContentOp,
    clock?: ContentClock,
    sessionStatus?: SessionRunState,
  ): ContentDeliveryTier {
    const armed = this.#registry.isArmed(sessionID);
    const tier = classifyContentDelivery({
      sessionID,
      selectedSessionID,
      armed,
      event,
    });
    this.#registry.observeContent(sessionID, event, sessionStatus, clock);
    return tier;
  }
}
