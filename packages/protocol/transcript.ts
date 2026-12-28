// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ContentOp,
  ContentSession,
  Message,
  ModelRef,
} from "./content.ts";
import type { Derived, TurnTiming, UsageSummary } from "./digest.ts";
import type { MessageBodyDigest } from "./message-bodies.ts";

export const MESSAGE_PAGE_SIZE = 10;
/** D82: one screenful of newest messages, independent of the native page size. */
export const MESSAGE_WINDOW_SIZE = 50;
export const MAX_MESSAGE_CURSOR_LENGTH = 4096;
/** Space for an empty replay checkpoint and its identity bookkeeping. */
export const MIN_MESSAGE_REPLAY_BYTES = 128;
export type MessageCursor = string;
/** Ordered within one producer lifetime; welcome retires a previous lifetime. */
export interface TranscriptVersion {
  generation: number;
  revision: number;
}
export interface TranscriptInvalidation {
  version: TranscriptVersion;
  /** Native reset may omit the session; core projects it to each owned demand. */
  sessionID?: string;
  /** Core stamps the admitted producer on the wire. */
  instanceID?: string;
  /** Prior owner when an explicit ownership handoff invalidates a session. */
  fromInstanceID?: string;
  /** Explicit ownership handoff resets producer version/clock authority. */
  reason?: "owner-changed";
}
export function compareTranscriptVersion(
  a: TranscriptVersion,
  b: TranscriptVersion,
): number {
  return a.generation - b.generation || a.revision - b.revision;
}
export interface TranscriptOwnerKey {
  sessionID: string;
  instanceID?: string;
}
export interface TranscriptReadWitness {
  owner: TranscriptOwnerKey;
  version: TranscriptVersion;
  clock?: ContentClock;
}
export interface TranscriptSuperseded extends TranscriptReadWitness {
  kind: "superseded";
}
export type TranscriptReadOutcome<T> =
  | { kind: "current"; value: T }
  | TranscriptSuperseded
  | { kind: "failed"; reason: unknown };

export function supersededTranscript(
  witness: TranscriptReadWitness,
): TranscriptSuperseded {
  return { kind: "superseded", ...witness };
}

export function isTranscriptSuperseded(
  value: unknown,
): value is TranscriptSuperseded {
  return typeof value === "object" && value !== null &&
    "kind" in value && value.kind === "superseded";
}
export function compareOwnedTranscriptVersion(
  owner: TranscriptOwnerKey,
  candidate: TranscriptVersion,
  other: TranscriptOwnerKey,
  observed: TranscriptVersion,
): number | undefined {
  if (
    owner.sessionID !== other.sessionID || owner.instanceID !== other.instanceID
  ) {
    return;
  }
  return compareTranscriptVersion(candidate, observed);
}

/** A scoped frame for an as-yet unlabelled session already passed core admission. */
export function transcriptInvalidationOwner(
  frame: TranscriptInvalidation,
  target: TranscriptOwnerKey,
): TranscriptOwnerKey | undefined {
  if (frame.sessionID !== undefined && frame.sessionID !== target.sessionID) {
    return;
  }
  if (frame.reason === "owner-changed") {
    if (
      frame.sessionID === undefined ||
      frame.instanceID === undefined ||
      frame.fromInstanceID === undefined ||
      frame.fromInstanceID === frame.instanceID
    ) return;
    if (
      target.instanceID !== undefined &&
      target.instanceID !== frame.fromInstanceID &&
      target.instanceID !== frame.instanceID
    ) return;
    return {
      sessionID: target.sessionID,
      instanceID: frame.instanceID,
    };
  }
  if (
    frame.instanceID !== undefined &&
    (frame.sessionID === undefined ||
      (target.instanceID !== undefined &&
        frame.instanceID !== target.instanceID))
  ) return;
  return {
    sessionID: target.sessionID,
    instanceID: frame.instanceID ?? target.instanceID,
  };
}
export interface ContentClock {
  epoch: string;
  seq: number;
}
export interface StreamStamp {
  /** UTF-16 source coverage, independent of Markdown presentation length. */
  sourceLength?: number;
  /** Retained event source whose transport continuity awaits reconciliation. */
  recovering?: boolean;
  epoch: string;
  generation: number;
  version: number;
  mode: "replace" | "appendable";
}
export interface LatestPrompt {
  id: string;
  agent?: string;
  model?: ModelRef;
  variant?: string;
}
export interface ReplyBoundary {
  turnID: string;
  firstID?: string;
  lastID?: string;
  complete: boolean;
}
/** Adapter-published cuts in a native reply, identified by native bodies. */
export interface QuestionTurnBoundary {
  /** Native prompt association, unchanged by the presentation cut. */
  turnID: string;
  firstID: string;
  lastID: string;
  /** One assistant response can publish multiple questions, in call order. */
  calls: readonly string[];
  timing?: TurnTiming;
}
export interface HelperSummary {
  state: "digesting" | "ready" | "unavailable";
  revision: number;
  progress: Derived<HelperProgress>;
}
export interface HelperProgress {
  toolCount: number | null;
  current?: { name: string; title?: string; startedAt?: number };
  time?: { start: number; end?: number };
}
export interface ClockedContent {
  clock: ContentClock;
  event: ContentOp;
}
/** Last browser-accepted position in a single session's producer lifetime. */
export interface TranscriptPosition {
  clock: ContentClock;
  version: TranscriptVersion;
}
export interface TranscriptDelta {
  from: TranscriptPosition;
  clock: ContentClock;
  events: ClockedContent[];
}
export function transcriptPosition(
  value: unknown,
): TranscriptPosition | undefined {
  if (!value || typeof value !== "object") return;
  const { clock, version } = value as Partial<TranscriptPosition>;
  if (
    !clock || typeof clock.epoch !== "string" || !clock.epoch ||
    clock.epoch.length > 128 || !Number.isSafeInteger(clock.seq) ||
    clock.seq < 0 ||
    !version || !Number.isSafeInteger(version.generation) ||
    version.generation < 0 ||
    !Number.isSafeInteger(version.revision) || version.revision < 0
  ) return;
  return {
    clock: { epoch: clock.epoch, seq: clock.seq },
    version: { generation: version.generation, revision: version.revision },
  };
}
export interface MessagePage {
  sessionID: string;
  /** Body revision witnesses for exact-ID archive reads, within clock.epoch. */
  revisions?: Record<string, number>;
  version: TranscriptVersion;
  clock: ContentClock;
  from: ContentClock;
  session: ContentSession;
  items: Message[];
  /** Every body of this page in order, when the reader sent `known`. Bodies it
   * already holds are named here and absent from `items`. */
  bodies?: MessageBodyDigest[];
  older: MessageCursor | null;
  prompt?: LatestPrompt;
  catchup: ClockedContent[];
  turns: Record<
    string,
    { summary?: Derived<UsageSummary>; boundary: ReplyBoundary }
  >;
  questionTurns?: readonly QuestionTurnBoundary[];
  helpers: Record<string, HelperSummary>;
  recovering: {
    messageID: string;
    partID: string;
    generation: number;
    state?: "recovering" | "unavailable";
  }[];
}
export interface MessagePageInput {
  sessionID: string;
  before?: MessageCursor;
  /** Request typed read settlements when the sidecar offers them. */
  readOutcome?: true;
  /** Explicit user retry, never implied by paging or baseline acquisition. */
  retryRecovery?: boolean;
  /** Bodies the reader holds exactly as delivered. An empty list asks for
   * digests only. Send it when the welcome offers `transcriptBodyDigests`. */
  known?: MessageBodyDigest[];
  /** Ship collapsed summaries for bulky completed tool calls (default true).
   * Pass `false` to request full tool bodies inline. */
  collapsedTools?: boolean;
}
export interface HeldMessageWindow {
  generation: number;
  items: Message[];
  /** As in MessagePage. */
  bodies?: MessageBodyDigest[];
}
export interface MessageSnapshotScope {
  messageIDs: string[];
  /** Witness-only validation: never acquire bodies, prompts or sources. */
  validate?: boolean;
  /** One body only, with no metadata enrichment that can read other bodies. */
  bodyOnly?: true;
}
export interface MessageSnapshotInput extends MessagePageInput {
  scope?: MessageSnapshotScope;
}
/** Values come only from the composing application's layered config. */
export interface MessagePolicy {
  bridgepages: number;
  prefetchms: number;
  prefetchbytes: number;
  coolms: number;
  preloadms: number;
  concurrency: number;
  replayops: number;
  replaybytes: number;
  recoveryconcurrency: number;
  recoverypending: number;
  retryms: number;
}
export function messagePolicy(value: unknown): MessagePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid message policy");
  }
  const object = value as Record<string, unknown>;
  const keys = [
    "bridgepages",
    "prefetchms",
    "prefetchbytes",
    "coolms",
    "preloadms",
    "concurrency",
    "replayops",
    "replaybytes",
    "recoveryconcurrency",
    "recoverypending",
    "retryms",
  ] as const;
  if (
    Object.keys(object).some((key) =>
      !keys.includes(key as typeof keys[number])
    )
  ) {
    throw new TypeError("Unknown message policy field");
  }
  for (const key of keys) {
    if (!Number.isSafeInteger(object[key]) || Number(object[key]) <= 0) {
      throw new TypeError(`messages.${key}: expected positive safe integer`);
    }
  }
  if (Number(object.replaybytes) < MIN_MESSAGE_REPLAY_BYTES) {
    throw new TypeError(
      `messages.replaybytes: must hold ${MIN_MESSAGE_REPLAY_BYTES} bookkeeping bytes`,
    );
  }
  return {
    bridgepages: Number(object.bridgepages),
    prefetchms: Number(object.prefetchms),
    prefetchbytes: Number(object.prefetchbytes),
    coolms: Number(object.coolms),
    preloadms: Number(object.preloadms),
    concurrency: Number(object.concurrency),
    replayops: Number(object.replayops),
    replaybytes: Number(object.replaybytes),
    recoveryconcurrency: Number(object.recoveryconcurrency),
    recoverypending: Number(object.recoverypending),
    retryms: Number(object.retryms),
  };
}
