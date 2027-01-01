// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AssistantMessage,
  ContentOp,
  Message,
  MessagePage,
  Part,
  ReplyBoundary,
  RunStatus,
} from "@otk/protocol";
import {
  compareMessages,
  isAssistantTerminal,
  isPendingInboxMessage,
  isRealPrompt,
  reduceMessage,
  retainStreamMessage,
  samePromptOrigin,
  storedHandoffDeferral,
} from "@otk/protocol";
import type { CoverageGap } from "./acquired-range.ts";
import type { SessionRevertState } from "./session-revert.ts";
import type { PendingSend } from "./pending-send.ts";
import { isRunAttemptRecord, workLogBookkeeping } from "./record-folds.ts";
import {
  createRecordProjection,
  type RecordProjection,
} from "./activity-spans.ts";
import { sessionBoundary } from "./boundaries.ts";
import { equalRecordContent, reconcileKeyed } from "./reconcile-keyed.ts";
import {
  projectTurnPathCollapse,
  type TurnPathCollapseState,
} from "./turn-path-collapse.ts";
import { normalizedReplyAgent } from "./message-presentation.ts";

export interface TranscriptReply {
  key: string;
  firstID: string;
  lastID: string;
  messageIDs: string[];
  segments: {
    messageID: string;
    turnID?: string;
    parts: Part[];
    agent?: string;
    model?: AssistantMessage["model"];
    time?: AssistantMessage["time"];
    created?: number;
  }[];
  message: Message;
  /** True for the sole run or the chronologically final slice of a split turn. */
  isTailRun?: boolean;
  runStatus?: RunStatus;
  retryEvidence?: readonly RetryEvidence[];
  pending?: boolean;
  send?: PendingSend;
  revision: number;
}
export interface RetryEvidence {
  messageID: string;
  part: Extract<Part, { kind: "external" }>;
  number: number;
  cause: string;
  scheduled: boolean;
}
export interface TranscriptProjectionState {
  /** New canonical tail rows, independent of paging, geometry and part edits. */
  appendRevision: number;
  messageIDs: string[];
  messagesByID: Record<string, Message>;
  replyIDs: string[];
  repliesByID: Record<string, TranscriptReply>;
  queuedIDs: Set<string>;
  queuedInboxIDs: Set<string>;
  records: RecordProjection;
  turnPathCollapse: TurnPathCollapseState;
}

export type TranscriptInsertion =
  | { kind: "older-page"; revision: number; rows: readonly string[] }
  | {
    kind: "live-commit";
    revision: number;
    prompt: string;
    rows: readonly string[];
  };
export const replyKey = (message: Message): string =>
  (message.role === "assistant" ||
      message.role === "context" && message.replyTo !== undefined)
    ? `reply:${message.replyTo ?? message.id}`
    : message.id;

/** Context rows that belong to the surrounding execution attempt (run-attempt
 * records and same-turn outgoing retry continuations without a completion
 * source) never split a contiguous assistant reply run. */
export function isSameTurnContinuationContext(message: Message): boolean {
  if (message.role !== "context" || message.replyTo !== undefined) return false;
  if (message.parts.length > 0 && message.parts.every(isRunAttemptRecord)) {
    return true;
  }
  const part = message.parts[0];
  return message.parts.length === 1 &&
    !sessionBoundary(message) &&
    part.kind === "external" &&
    part.activity?.summary?.kind === "context";
}

/** Whether `previous` belongs to the same logical reply run as `ids` rather
 * than a different run whose ordinal key (`reply:<turnID>[:N]`) shifted when
 * older pages prepended earlier runs of the same turn. */
export function sameReplyRun(
  previous: Pick<TranscriptReply, "messageIDs"> | undefined,
  ids: readonly string[],
): boolean {
  if (!previous?.messageIDs.length || !ids.length) return false;
  const prev = new Set(previous.messageIDs);
  return ids.some((id) => prev.has(id));
}

const IN_TURN_ACTIVITY_KINDS = new Set([
  "system",
  "permission",
  "context",
]);

/** Routine non-boundary, non-outgoing, non-milestone, non-error/non-pending
 * context rows (mid-turn `system` instruction updates, settled routine
 * `permission` outcomes, generic non-outgoing `context`) belong inside their
 * enclosing `reply:<turnID>` run rather than shattering one turn into separate
 * replies. Never absorbs `question`, `form`, `subagent`/`shell` delegation
 * milestones, `outgoing` user actions, boundaries, or pending/failed breakouts. */
export function isInTurnActivityRecord(message: Message): boolean {
  if (message.role !== "context" || !message.parts.length) return false;
  if (message.replyTo === message.id) return false;
  if (sessionBoundary(message)) return false;
  return message.parts.every((part) => {
    if (part.kind !== "external" || part.failure) return false;
    if (isRunAttemptRecord(part)) return false;
    if (workLogBookkeeping(part) === "completion") return false;
    const activity = part.activity;
    if (!activity || activity.layout !== "row") return false;
    if (activity.direction === "outgoing" || activity.category === "outgoing") {
      return false;
    }
    if (activity.tone === "error") return false;
    if (activity.category === "delegation") return false;
    const summaryKind = activity.summary?.kind;
    if (!summaryKind || !IN_TURN_ACTIVITY_KINDS.has(summaryKind)) {
      return false;
    }
    if (activity.state) {
      if (
        activity.state.facts.active || activity.state.facts.terminal !== true
      ) {
        return false;
      }
    }
    return true;
  });
}

/** Whole-turn run status and retry evidence belong exclusively to the tail
 * slice of a turn so earlier slices preceding a genuine boundary (such as
 * mid-turn compaction) stay settled and never show duplicate footers or
 * live `counting...` chrome. */
export function replyRunFactsForSlice(
  facts: {
    runStatus?: RunStatus;
    retryEvidence?: readonly RetryEvidence[];
  },
  isTailRun: boolean,
): {
  runStatus?: RunStatus;
  retryEvidence?: readonly RetryEvidence[];
} {
  return isTailRun ? facts : { runStatus: undefined, retryEvidence: undefined };
}

/** Partition one logical `reply:<turnID>` bucket into contiguous runs so a
 * single reply group never spans an intervening boundary/milestone context row,
 * while absorbing routine in-turn activity records (e.g. mid-turn `system` and
 * settled `permission` rows) chronologically between turn members. */
export function partitionReplyRuns(
  baseKey: string,
  orderedIDs: readonly string[],
  read: (id: string) => Message | undefined,
  keyOf: (message: Message) => string,
): { key: string; ids: string[] }[] {
  const runs: string[][] = [];
  let current: string[] = [];
  let pendingAbsorb: string[] = [];
  for (const id of orderedIDs) {
    const message = read(id);
    if (!message) continue;
    const messageKey = keyOf(message);
    if (messageKey === baseKey) {
      if (pendingAbsorb.length) {
        current.push(...pendingAbsorb);
        pendingAbsorb = [];
      }
      current.push(id);
    } else if (
      current.length > 0 &&
      !messageKey.startsWith("reply:") &&
      isInTurnActivityRecord(message)
    ) {
      pendingAbsorb.push(id);
    } else if (
      message.role === "context" &&
      isSameTurnContinuationContext(message)
    ) {
      continue;
    } else if (message.role === "context") {
      pendingAbsorb = [];
      if (current.length) {
        runs.push(current);
        current = [];
      }
    } else {
      pendingAbsorb = [];
    }
  }
  if (current.length) runs.push(current);
  return runs.map((ids, index) => ({
    key: index === 0 ? baseKey : `${baseKey}:${index}`,
    ids,
  }));
}
export const revertRecordKey = (boundaryID: string) => `revert:${boundaryID}`;
export const revertFlowBoundary = (
  state: SessionRevertState,
): string | undefined =>
  state.record?.boundaryID ??
    (state.phase === "staging" ? state.confirmation?.messageID : undefined);
/** Display-only adjunct. Retained records never enter live body/sync ownership. */
export function createRevertRecordProjection(): (
  source: Pick<TranscriptProjectionState, "records" | "repliesByID">,
  state: SessionRevertState,
) => RecordProjection {
  let revision = 0, previous: unknown[] = [];
  return (source, state) => {
    const boundaryID = revertFlowBoundary(state);
    if (!boundaryID) return source.records;
    const signature = [
      source.records,
      state.messages,
      state.phase,
      state.dismissed,
      state.error,
      boundaryID,
    ];
    if (signature.some((value, at) => value !== previous[at])) {
      revision++;
      previous = signature;
    }
    const key = revertRecordKey(boundaryID), messages = state.messages ?? [];
    const anchor = messages.find((m) => m.id === boundaryID);
    const members = [...new Set(messages.map(replyKey))];
    const group = { key, members, title: "Reverted", revision };
    const keys = [...source.records.keys];
    const at = keys.findIndex((id) => {
      const first = source.records.groups[id]?.members[0] ?? id;
      const message = source.repliesByID[first]?.message;
      return message &&
        (anchor ? compareMessages(message, anchor) > 0 : state.record?.prompt &&
          message.time.created > state.record.prompt.time);
    });
    keys.splice(at < 0 ? keys.length : at, 0, key);
    return {
      ...source.records,
      keys,
      revision: source.records.revision + revision,
      groups: { ...source.records.groups, [key]: group },
      revisions: { ...source.records.revisions, [key]: revision },
    };
  };
}
const compare = compareMessages;
/** History first, then native inbox input that has not entered the
 * conversation yet, in native order. OTK's own unsent rows rank by their
 * provisional order after both (see localOrder). */
function inboxRank(message: Message): number {
  return isPendingInboxMessage(message) ? 1 : 0;
}
/** A send proven by native message or part evidence, or already marked
 * committed, leaves the provisional tail so newer history cannot sort above it. */
export function shouldDemoteProvisional(
  evidence: "message" | "part" | undefined,
  sendPhase: PendingSend["phase"] | undefined,
): boolean {
  return evidence === "message" || evidence === "part" ||
    sendPhase === "committed";
}
const runObservation = (message: Message | undefined) =>
  message?.role === "assistant" || message?.role === "context"
    ? message.runStatus
    : undefined;

/** Retry context can be a separate retained message, not a reply segment. */
function runEvidence(message: Message, status: RunStatus): RetryEvidence[] {
  return message.parts.flatMap((part) => {
    if (part.kind !== "external" || !isRunAttemptRecord(part)) return [];
    const retry = typeof part.runAttempt === "object"
      ? part.runAttempt
      : status.state === "retrying" && status.attempt > 1
      ? { number: status.attempt - 1, cause: status.cause }
      : undefined;
    return retry
      ? [{
        ...retry,
        messageID: message.id,
        part,
        scheduled: message.role === "context",
      }]
      : [];
  });
}

/** A duplicate success is not recovery without intervening assistant work. */
export function shouldPreserveFailedRunStatus(
  previous: RunStatus | undefined,
  next: RunStatus,
  assistantWork: readonly Message[] = [],
): boolean {
  return previous?.state === "failed" && next.state === "done" &&
    previous.turnID === next.turnID &&
    !assistantWork.some((message) =>
      message.role === "assistant" &&
      (message.replyTo ?? message.id) === next.turnID &&
      [message.time.created, message.time.lastOutput].some((at) =>
        at !== undefined && at > previous.at && at <= next.at
      )
    );
}

/** A settled execution cannot be reopened by a retained attempt observation. */
function latestRunStatus(
  statuses: Iterable<RunStatus>,
  assistantWork: readonly Message[],
): RunStatus | undefined {
  const rank = { running: 0, retrying: 1, done: 2, failed: 3 };
  let latest: RunStatus | undefined;
  for (
    const status of [...statuses].sort((a, b) =>
      a.at - b.at || rank[a.state] - rank[b.state]
    )
  ) {
    if (shouldPreserveFailedRunStatus(latest, status, assistantWork)) continue;
    const settled = rank[status.state] >= 2;
    const previousSettled = latest && rank[latest.state] >= 2;
    if (
      !latest ||
      (settled !== previousSettled
        ? settled
        : status.at > latest.at || status.at === latest.at &&
            rank[status.state] > rank[latest.state])
    ) latest = status;
  }
  return latest;
}
const dictionary = <T>(): Record<string, T> => Object.create(null);
/** V1 can publish the header before the native parts that prove a prompt.
 * It is an activity record for an unknown ID, but cannot reclassify the same
 * unresolved prompt as an activity group while its native body is arriving. */
function isIncompletePromptHeader(
  message: Message,
  send: PendingSend | undefined,
): boolean {
  return message.role === "context" && send?.phase !== "committed" &&
    send?.message.sessionID === message.sessionID;
}
const sameMessage = (a: Message, b: Message): boolean =>
  a.id === b.id && equalRecordContent(a, b);

function retainParts(previous: Message, next: Message): Message {
  const parts = reconcileKeyed(previous.parts, next.parts, (part) => part.id);
  return parts === next.parts ? next : { ...next, parts };
}
/** Explicit neutral activity facts, shared by queue admission and presentation. */
export function hasActiveRecord(message: Message): boolean {
  return message.role === "context" &&
    message.parts.some((part) =>
      part.kind === "external" && part.activity?.state?.facts.active === true
    );
}
/** One progress owner for the active turn, borrowing canonical queue membership. */
export function activeProgressRecord(
  { messageIDs, messagesByID, queuedIDs }: Pick<
    TranscriptProjectionState,
    "messageIDs" | "messagesByID" | "queuedIDs"
  >,
): string | undefined {
  let record: string | undefined;
  for (let i = messageIDs.length - 1; i >= 0; i--) {
    const message = messagesByID[messageIDs[i]];
    if (!message) break;
    if (message.role === "user") {
      if (queuedIDs.has(message.id)) continue;
      break;
    }
    if (message.role === "assistant" && !isAssistantTerminal(message)) {
      return undefined;
    }
    if (!record && hasActiveRecord(message)) record = message.id;
  }
  return record;
}

/** Binary-insert `id` while preventing a `sourceOrder`-less pivot from
 * mis-directing a `sourceOrder`-bearing target across a non-monotonic clock. */
export function insertOrderedKey<T>(
  ids: readonly string[],
  id: string,
  read: (id: string) => T,
  order: (a: T, b: T) => number,
  meta: (value: T) => { rank: number; hasSourceOrder: boolean },
): string[] {
  const result = [...ids];
  const target = read(id);
  const targetMeta = meta(target);
  let low = 0, high = result.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const pivot = read(result[middle]);
    const pivotMeta = meta(pivot);
    if (
      targetMeta.hasSourceOrder && !pivotMeta.hasSourceOrder &&
      pivotMeta.rank === targetMeta.rank
    ) {
      let left = middle - 1;
      while (left >= low) {
        const candidate = read(result[left]);
        const candidateMeta = meta(candidate);
        if (candidateMeta.rank !== targetMeta.rank) {
          left = -1;
          break;
        }
        if (candidateMeta.hasSourceOrder) break;
        left--;
      }
      if (left >= low && order(read(result[left]), target) >= 0) {
        high = left;
        continue;
      }
      let right = middle + 1;
      while (right < high) {
        const candidate = read(result[right]);
        const candidateMeta = meta(candidate);
        if (candidateMeta.rank !== targetMeta.rank) {
          right = high;
          break;
        }
        if (candidateMeta.hasSourceOrder) break;
        right++;
      }
      if (right < high && order(read(result[right]), target) < 0) {
        low = right + 1;
        continue;
      }
    }
    if (order(pivot, target) < 0) low = middle + 1;
    else high = middle;
  }
  result.splice(low, 0, id);
  return result;
}

function insert(
  ids: string[],
  id: string,
  read: (id: string) => Message,
  order = compare,
  rank: (message: Message) => number = () => 0,
): string[] {
  return insertOrderedKey(ids, id, read, order, (message) => ({
    rank: rank(message),
    hasSourceOrder: message.sourceOrder !== undefined,
  }));
}
/** Sole canonical body and grouping owner. Compatibility arrays are explicit lazy reads. */
export interface TranscriptProjection {
  pendingSends(): readonly PendingSend[];
  readonly state: TranscriptProjectionState;
  /** Complete insertion provenance against this projection's previous order. */
  insertion(
    kind: TranscriptInsertion["kind"],
    messages: readonly string[],
  ): (revision: number) => TranscriptInsertion | undefined;
  send(value: PendingSend): void;
  /** Retire a local entry refused before native dispatch; committed source wins. */
  cancelSend(messageID: string, withdrawn?: boolean): void;
  started(messageID: string): boolean;
  startedExact(messageID: string): boolean;
  finished(messageID: string): boolean;
  entry(messageID: string): TranscriptReply | undefined;
  committed(messageID: string): boolean;
  materialized(messageID: string): boolean;
  releaseCommittedSends(): void;
  messages(): Message[];
  reset(
    messages: readonly Message[],
    source?: { sameSource: boolean; keepParked: boolean },
  ): void;
  reconcile(
    messages: readonly Message[],
    source?: Pick<MessagePage, "clock" | "revisions">,
  ): void;
  merge(messages: readonly Message[]): void;
  retain(ids: Set<string>): void;
  park(ids: readonly string[]): void;
  gaps(values: readonly CoverageGap[]): void;
  boundaries(values: readonly ReplyBoundary[]): void;
  boundary(turnID: string): ReplyBoundary | undefined;
  busy(value: boolean): boolean;
  apply(op: ContentOp): boolean;
  helpers(
    read: (id: string) => import("@otk/protocol").HelperSummary | undefined,
  ): boolean;
  usesMetadata(ids: ReadonlySet<string>): boolean;
}
export function createTranscriptProjection(): TranscriptProjection {
  const records = createRecordProjection();
  let recordValue = records.reconcile([], {});
  const state: TranscriptProjectionState = {
    appendRevision: 0,
    messageIDs: [],
    messagesByID: dictionary<Message>(),
    replyIDs: [],
    repliesByID: dictionary<TranscriptReply>(),
    queuedIDs: new Set(),
    queuedInboxIDs: new Set(),
    records: recordValue,
    turnPathCollapse: projectTurnPathCollapse({
      keys: recordValue.keys,
      groups: recordValue.groups,
      replies: {},
    }),
  };
  const parts = new Map<string, Map<string, number>>();
  const witnesses = new Map<string, { epoch: string; revision: number }>();
  const sends = new Map<string, PendingSend>();
  // Local rows follow acquired source until a native message supplies their
  // chronology. This rank never enters a Message or the reload checkpoint.
  const provisional = new Map<string, number>();
  let sendRank = 0;
  const pendingRank = (message: Message) =>
    provisional.has(message.id) ? 2 : inboxRank(message);
  const localOrder = (a: string, b: string): number | undefined => {
    const left = provisional.get(a), right = provisional.get(b);
    if (left === undefined) return right === undefined ? undefined : -1;
    return right === undefined ? 1 : left - right;
  };
  const compareProjected = (a: Message, b: Message): number =>
    pendingRank(a) - pendingRank(b) ||
    (localOrder(a.id, b.id) ?? compare(a, b));
  const localParts = new Set<string>();
  // A parked warm body stays in the canonical map but owns no ordered row or
  // reply segment until a native cursor acquires its interval again.
  const parked = new Set<string>();
  const entryKey = (message: Message) =>
    sends.get(message.id)?.intent.key ?? replyKey(message);
  let replacing = false;
  const helperLinks = new Map<string, Map<string, string>>();
  const helperChildren = new Map<string, number>();
  const helperPart = (message: string, part: string, value?: Part) => {
    const links = helperLinks.get(message) ?? new Map<string, string>();
    const previous = links.get(part);
    const next = value?.kind === "tool" && value.call.tool === "task"
      ? value.call.childSessionID
      : undefined;
    if (previous !== next) {
      if (previous) {
        const count = helperChildren.get(previous)! - 1;
        if (count) helperChildren.set(previous, count);
        else helperChildren.delete(previous);
      }
      if (next) helperChildren.set(next, (helperChildren.get(next) ?? 0) + 1);
    }
    if (
      value?.kind === "tool" && value.call.tool === "task" &&
      value.call.childSessionID
    ) links.set(part, value.call.childSessionID);
    else links.delete(part);
    if (links.size) helperLinks.set(message, links);
    else helperLinks.delete(message);
  };
  const clearHelper = (message: string) => {
    for (const part of helperLinks.get(message)?.keys() ?? []) {
      helperPart(message, part);
    }
  };
  const boundaries = new Map<string, ReplyBoundary>();
  const lastHeaders = new Map<string, Message>();
  const assistantHeaders = new Map<string, AssistantMessage>();
  const turnMembers = new Map<string, string[]>();
  const turnRunKeys = new Map<string, string[]>();
  const absorbedBy = new Map<string, string>();
  const baseAbsorbed = new Map<string, Set<string>>();
  type Observation = { status: RunStatus; evidence: RetryEvidence[] };
  const runObservations = new Map<string, Map<string, Observation>>();
  let collapseDirty = false;
  const runFacts = (turn: string) => {
    const facts = [...(runObservations.get(turn)?.values() ?? [])];
    return {
      runStatus: latestRunStatus(
        facts.map(({ status }) => status),
        (turnMembers.get(`reply:${turn}`) ?? []).map((id) =>
          state.messagesByID[id]
        ),
      ),
      retryEvidence: facts.flatMap(({ evidence }) => evidence),
    };
  };
  const sameRetryEvidence = (
    a: readonly RetryEvidence[] | undefined,
    b: readonly RetryEvidence[] | undefined,
  ): boolean => {
    const left = a ?? [], right = b ?? [];
    return left.length === right.length &&
      left.every((item, index) => item.part === right[index].part);
  };
  const updateRun = (
    previous: Message | undefined,
    next: Message | undefined,
  ) => {
    const before = runObservation(previous), after = runObservation(next);
    if (!before && !after) return;
    const oldEvidence = before &&
      runObservations.get(before.turnID)?.get(previous!.id)?.evidence;
    const evidence = after ? runEvidence(next!, after) : [];
    if (
      before === after && evidence.length === (oldEvidence?.length ?? 0) &&
      evidence.every((item, index) => item.part === oldEvidence?.[index].part)
    ) return;
    if (before) {
      const facts = runObservations.get(before.turnID);
      facts?.delete(previous!.id);
      if (!facts?.size) runObservations.delete(before.turnID);
    }
    if (after) {
      let facts = runObservations.get(after.turnID);
      if (!facts) runObservations.set(after.turnID, facts = new Map());
      facts.set(next!.id, { status: after, evidence });
    }
    for (const turn of new Set([before?.turnID, after?.turnID])) {
      if (!turn) continue;
      const keys = turnRunKeys.get(`reply:${turn}`) ??
        [state.repliesByID[`reply:${turn}`] ? `reply:${turn}` : turn];
      const facts = runFacts(turn);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const reply = state.repliesByID[key];
        if (!reply || reply.message.role === "user") continue;
        const isTailRun = i === keys.length - 1;
        const sliceFacts = replyRunFactsForSlice(facts, isTailRun);
        if (
          reply.isTailRun === isTailRun &&
          reply.runStatus === sliceFacts.runStatus &&
          sameRetryEvidence(reply.retryEvidence, sliceFacts.retryEvidence)
        ) continue;
        state.repliesByID[key] = {
          ...reply,
          isTailRun,
          ...sliceFacts,
          revision: reply.revision + 1,
        };
        collapseDirty = true;
      }
    }
  };
  const segmentByID = new Map<string, TranscriptReply["segments"][number]>();
  const locations = new Map<string, { key: string; index: number }>();
  const partReads = new Map<string, () => Part[]>();
  const answers = new Map<string, number>();
  const userClocks = new Map<string, number>(),
    unfinishedClocks = new Map<string, number>();
  const pendingTurns = new Set<string>(),
    pendingUsers = new Set<string>(),
    touched = new Set<string>();
  let userOrder: string[] = [], unfinishedOrder: string[] = [];
  let busy = false, detached: Message[] | undefined;
  let recordOrder: readonly string[] | undefined, recordsDirty = true;
  let gaps: readonly CoverageGap[] = [];
  const read = (id: string) => state.messagesByID[id];
  const nativeTail = () => {
    const ids = state.messageIDs, last = ids.at(-1);
    if (last === undefined || !provisional.has(last)) return read(last ?? "");
    // The provisional suffix must not hide native appends from the viewport.
    let low = 0, high = ids.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (provisional.has(ids[mid])) high = mid;
      else low = mid + 1;
    }
    return read(ids[low - 1] ?? "");
  };
  const boundary = () => {
    const id = unfinishedOrder.at(-1);
    return id === undefined ? Infinity : unfinishedClocks.get(id)!;
  };
  const ordered = (ids: string[], id: string, clocks: Map<string, number>) => {
    const result = [...ids];
    let low = 0, high = result.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const order = clocks.get(result[mid])! - clocks.get(id)! ||
        (localOrder(result[mid], id) ?? result[mid].localeCompare(id));
      if (order < 0) low = mid + 1;
      else high = mid;
    }
    result.splice(low, 0, id);
    return result;
  };
  const userAfter = (time: number) => {
    let low = 0, high = userOrder.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (userClocks.get(userOrder[mid])! <= time) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const header = (
    previous: Message | undefined,
    next: Message | undefined,
    promoted: boolean,
  ) => {
    const oldTurn = previous?.role === "assistant"
      ? previous.replyTo
      : undefined;
    const newTurn = next?.role === "assistant" ? next.replyTo : undefined;
    const oldUnfinished = previous && ((previous.role === "assistant" &&
      !isAssistantTerminal(previous)) || hasActiveRecord(previous));
    const newUnfinished = next && ((next.role === "assistant" &&
      !isAssistantTerminal(next)) || hasActiveRecord(next));
    const prevInbox = isPendingInboxMessage(previous);
    const nextInbox = isPendingInboxMessage(next);
    const prevDelivery = prevInbox ? previous.inbox.delivery : undefined;
    const nextDelivery = nextInbox ? next.inbox.delivery : undefined;
    if (
      !promoted && previous?.role === next?.role &&
      previous?.time.created === next?.time.created &&
      previous?.sourceOrder === next?.sourceOrder &&
      (previous?.role !== "user" || next?.role !== "user" ||
        samePromptOrigin(previous.origin, next.origin)) &&
      prevInbox === nextInbox &&
      prevDelivery === nextDelivery &&
      oldTurn === newTurn &&
      oldUnfinished === newUnfinished
    ) return;
    if (prevInbox !== nextInbox) {
      if (previous) touched.add(previous.id);
      if (next) touched.add(next.id);
    }
    const before = boundary(), current = userOrder.at(-1);
    if (oldTurn !== newTurn) {
      if (oldTurn !== undefined) {
        const count = answers.get(oldTurn)! - 1;
        if (count) answers.set(oldTurn, count);
        else answers.delete(oldTurn);
        touched.add(oldTurn);
      }
      if (newTurn !== undefined) {
        answers.set(newTurn, (answers.get(newTurn) ?? 0) + 1);
        touched.add(newTurn);
      }
    }
    if (previous && isRealPrompt(previous)) {
      userClocks.delete(previous.id);
      userOrder = userOrder.filter((id) => id !== previous.id);
      touched.add(previous.id);
    }
    if (next && isRealPrompt(next)) {
      const time = provisional.has(next.id)
        ? Infinity
        : next.sourceOrder ?? next.time.created;
      userClocks.set(next.id, time);
      userOrder = ordered(userOrder, next.id, userClocks);
      touched.add(next.id);
    }
    if (oldUnfinished) {
      unfinishedClocks.delete(previous!.id);
      unfinishedOrder = unfinishedOrder.filter((id) => id !== previous!.id);
    }
    if (newUnfinished) {
      unfinishedClocks.set(next!.id, next!.sourceOrder ?? next!.time.created);
      unfinishedOrder = ordered(unfinishedOrder, next!.id, unfinishedClocks);
    }
    const after = boundary(), selected = userOrder.at(-1);
    if (current !== selected) {
      if (current !== undefined) touched.add(current);
      if (selected !== undefined) touched.add(selected);
    }
    if (busy && before !== after) {
      const first = userAfter(Math.min(before, after)),
        end = userAfter(Math.max(before, after));
      for (let i = first; i < end; i++) touched.add(userOrder[i]);
    }
  };
  const orderGroup = (key: string) => {
    const position = (key: string) => {
      const message = read(state.repliesByID[key].messageIDs[0]);
      const prompt = message.role !== "user" && message.replyTo
        ? read(message.replyTo)
        : undefined;
      const anchor = prompt && compareProjected(message, prompt) < 0
        ? prompt
        : undefined;
      return { message: anchor ?? message, reply: anchor ? 1 : 0 };
    };
    state.replyIDs = insertOrderedKey(
      state.replyIDs.filter((id) => id !== key),
      key,
      position,
      (other, target) =>
        compareProjected(other.message, target.message) ||
        other.reply - target.reply,
      (pos) => ({
        rank: pendingRank(pos.message),
        hasSourceOrder: pos.message.sourceOrder !== undefined,
      }),
    );
  };
  const group = (
    key: string,
    ids: string[],
    changed?: Message,
    reordered = false,
    isTailRun?: boolean,
  ) => {
    collapseDirty = true;
    const previous = state.repliesByID[key];
    if (!ids.length) {
      const turn = previous?.message.role === "assistant"
        ? previous.message.replyTo
        : undefined;
      if (turn !== undefined && pendingTurns.delete(turn)) touched.add(turn);
      lastHeaders.delete(key);
      assistantHeaders.delete(key);
      partReads.delete(key);
      delete state.repliesByID[key];
      state.replyIDs = state.replyIDs.filter((id) => id !== key);
      return;
    }
    const first = previous?.messageIDs[0] === ids[0] && changed?.id !== ids[0]
      ? previous.message
      : read(ids[0]);
    const last =
      previous?.messageIDs.at(-1) === ids.at(-1) && changed?.id !== ids.at(-1)
        ? lastHeaders.get(key)!
        : read(ids.at(-1)!);
    lastHeaders.set(key, last);
    // Source position and assistant reply authority are independent. Membership
    // changes may inspect this group; ordinary parts retain the indexed header.
    let assistant = assistantHeaders.get(key);
    if (
      !previous || previous.messageIDs !== ids ||
      (changed?.id === assistant?.id && changed?.role !== "assistant")
    ) {
      assistant = undefined;
      for (let i = ids.length - 1; i >= 0; i--) {
        const member = read(ids[i]);
        if (member.role === "assistant") {
          assistant = member;
          break;
        }
      }
    } else if (
      changed?.role === "assistant" &&
      (!assistant || changed.id === assistant.id ||
        compare(assistant, changed) < 0)
    ) {
      assistant = changed;
    }
    if (assistant) assistantHeaders.set(key, assistant);
    else assistantHeaders.delete(key);
    let segments: TranscriptReply["segments"];
    const location = changed && locations.get(changed.id);
    if (previous?.messageIDs === ids && changed && location?.key === key) {
      const segment = segmentByID.get(changed.id)!;
      segments = previous.segments;
      if (segments[location.index] !== segment) {
        segments = [...segments];
        segments[location.index] = segment;
      }
    } else {
      segments = ids.map((id, index) => {
        locations.set(id, { key, index });
        return segmentByID.get(id)!;
      });
    }
    // Flatten only this changed reply on explicit parts access. Historical groups stay untouched.
    let readParts = partReads.get(key);
    if (!readParts || segments !== previous?.segments) {
      let flat: Part[] | undefined;
      readParts = () => flat ??= segments.flatMap((segment) => segment.parts);
      partReads.set(key, readParts);
    }
    const partsForReply = readParts;
    const authority = assistant ?? last;
    const message: Message = {
      ...authority,
      id: first.id,
      sourceOrder: first.sourceOrder,
      time: { ...authority.time },
      get parts() {
        return partsForReply();
      },
    };
    const oldTurn = previous?.message.role === "assistant"
      ? previous.message.replyTo
      : undefined;
    const newTurn = message.role === "assistant" ? message.replyTo : undefined;
    if (
      oldTurn !== undefined && oldTurn !== newTurn &&
      pendingTurns.delete(oldTurn)
    ) touched.add(oldTurn);
    const priorRun = sameReplyRun(previous, ids) ? previous : undefined;
    if (message.role === "assistant") {
      message.interrupted = !!(priorRun?.message.role === "assistant" &&
        priorRun.message.interrupted) || message.interrupted;
      message.error ??= priorRun?.message.role === "assistant"
        ? priorRun.message.error
        : undefined;
      if (message.replyTo !== undefined) {
        const pending = !isAssistantTerminal(message);
        if (pendingTurns.has(message.replyTo) !== pending) {
          if (pending) pendingTurns.add(message.replyTo);
          else pendingTurns.delete(message.replyTo);
          touched.add(message.replyTo);
        }
      }
    }
    const logicalTurn = message.role === "assistant" ||
        message.role === "context" && message.replyTo !== undefined
      ? (message.replyTo ?? first.id)
      : first.id;
    const keysForTurn = turnRunKeys.get(`reply:${logicalTurn}`);
    const tail = isTailRun ??
      (!keysForTurn?.length || keysForTurn.at(-1) === key);
    const splitRun = key !== `reply:${logicalTurn}` &&
      key.startsWith("reply:");
    const boundary = !splitRun && message.role === "assistant"
      ? boundaries.get(message.replyTo ?? message.id)
      : undefined;
    state.repliesByID[key] = {
      key,
      firstID: boundary?.firstID ?? first.id,
      lastID: boundary?.lastID &&
          (!priorRun || priorRun.lastID !== priorRun.messageIDs.at(-1))
        ? boundary.lastID
        : last.id,
      messageIDs: ids,
      segments,
      message,
      isTailRun: tail,
      ...(message.role !== "user"
        ? priorRun && priorRun.isTailRun === tail
          ? {
            runStatus: priorRun.runStatus,
            retryEvidence: priorRun.retryEvidence,
          }
          : replyRunFactsForSlice(runFacts(logicalTurn), tail)
        : {}),
      pending: priorRun?.pending,
      send: sends.get(first.id),
      revision: (previous?.revision ?? 0) + 1,
    };
    const updated = records.update(key, state.repliesByID[key].revision);
    if (updated !== recordValue) {
      state.records = state.records === recordValue ? updated : {
        ...updated,
        keys: state.records.keys,
        revisions: {
          ...state.records.revisions,
          [key]: updated.revisions[key],
        },
      };
      recordValue = updated;
    }
    if (
      !previous || previous.messageIDs[0] !== ids[0] ||
      changed?.id === ids[0] && reordered
    ) orderGroup(key);
  };
  function updateTurnPathCollapse() {
    if (!collapseDirty) return;
    state.turnPathCollapse = projectTurnPathCollapse({
      keys: state.records.keys,
      groups: state.records.groups,
      replies: state.repliesByID,
    });
    collapseDirty = false;
  }
  const queues = () => {
    const current = userOrder.at(-1), cutoff = boundary();
    let queued = state.queuedIDs;
    let queuedInbox = state.queuedInboxIDs;
    for (const id of touched) {
      const created = userClocks.get(id);
      const message = read(id);
      const inInbox = !parked.has(id) && isPendingInboxMessage(message);
      if (queuedInbox.has(id) !== inInbox) {
        if (queuedInbox === state.queuedInboxIDs) {
          queuedInbox = new Set(queuedInbox);
        }
        if (inInbox) queuedInbox.add(id);
        else queuedInbox.delete(id);
      }
      const inQueue = message?.role === "user" && (inInbox ||
        !sends.has(id) && busy && created !== undefined && created > cutoff &&
          !answers.has(id));
      if (queued.has(id) !== inQueue) {
        if (queued === state.queuedIDs) queued = new Set(queued);
        if (inQueue) queued.add(id);
        else queued.delete(id);
      }
      const key = sends.get(id)?.intent.key ?? id;
      const previous = state.repliesByID[key];
      const value = busy && created !== undefined &&
        (id === current || inQueue || pendingTurns.has(id));
      if (value) pendingUsers.add(id);
      else pendingUsers.delete(id);
      if (previous && previous.pending !== value) {
        state.repliesByID[key] = { ...previous, pending: value };
      }
    }
    state.queuedIDs = queued;
    state.queuedInboxIDs = queuedInbox;
    touched.clear();
    if (recordsDirty || recordOrder !== state.replyIDs) {
      const breaks = new Set<string>();
      for (const gap of gaps) {
        const location = locations.get(gap.older);
        if (location) breaks.add(location.key);
      }
      recordValue = records.reconcile(
        state.replyIDs,
        state.repliesByID,
        breaks,
      );
      state.records = recordValue;
      if (breaks.size) {
        const after = new Map<string, string[]>();
        const revisions = { ...recordValue.revisions };
        for (const gap of gaps) {
          const reply = locations.get(gap.older)?.key;
          const key = reply && recordValue.owners[reply];
          if (!key) continue;
          const keys = after.get(key) ?? [];
          keys.push(gap.key);
          after.set(key, keys);
          revisions[gap.key] = 0;
        }
        state.records = {
          ...recordValue,
          keys: recordValue.keys.flatMap((
            key,
          ) => [key, ...after.get(key) ?? []]),
          revisions,
        };
      }
      recordOrder = state.replyIDs;
      recordsDirty = false;
      collapseDirty = true;
    }
    updateTurnPathCollapse();
  };
  const indexInOrder = (id: string): number => {
    const target = read(id);
    if (!target) return -1;
    let low = 0, high = state.messageIDs.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareProjected(read(state.messageIDs[mid]), target) < 0) {
        low = mid + 1;
      } else high = mid;
    }
    return state.messageIDs[low] === id ? low : state.messageIDs.indexOf(id);
  };
  const neighborReplyBase = (
    index: number,
    step: -1 | 1,
  ): string | undefined => {
    for (
      let i = index + step;
      i >= 0 && i < state.messageIDs.length;
      i += step
    ) {
      const neighbor = read(state.messageIDs[i]);
      if (
        !neighbor ||
        isSameTurnContinuationContext(neighbor) ||
        isInTurnActivityRecord(neighbor)
      ) continue;
      const base = entryKey(neighbor);
      return base.startsWith("reply:") ? base : undefined;
    }
    return undefined;
  };
  const releaseAbsorbed = (
    baseKey: string,
    nextAbsorbed?: ReadonlySet<string>,
  ) => {
    const prev = baseAbsorbed.get(baseKey);
    if (!prev?.size) return;
    for (const id of prev) {
      if (nextAbsorbed?.has(id)) continue;
      if (absorbedBy.get(id) === baseKey) absorbedBy.delete(id);
      const message = read(id);
      if (!message || parked.has(id)) continue;
      const standaloneKey = entryKey(message);
      if (!standaloneKey.startsWith("reply:") && !absorbedBy.has(id)) {
        group(standaloneKey, [id], message, false, true);
        recordsDirty = true;
      }
    }
  };
  const syncReplyRuns = (
    baseKey: string,
    changed?: Message,
    reordered = false,
  ) => {
    const members = turnMembers.get(baseKey) ?? [];
    const oldKeys = turnRunKeys.get(baseKey) ?? [];
    if (!members.length) {
      for (const oldKey of oldKeys) group(oldKey, []);
      turnRunKeys.delete(baseKey);
      releaseAbsorbed(baseKey);
      baseAbsorbed.delete(baseKey);
      return;
    }
    const firstIdx = indexInOrder(members[0]);
    const lastIdx = indexInOrder(members.at(-1)!);
    const span = firstIdx >= 0 && lastIdx >= firstIdx
      ? state.messageIDs.slice(firstIdx, lastIdx + 1)
      : members;
    const runs = partitionReplyRuns(baseKey, span, read, entryKey);
    const nextAbsorbed = new Set<string>();
    for (const run of runs) {
      for (const id of run.ids) {
        const message = read(id);
        if (message && entryKey(message) !== baseKey) {
          nextAbsorbed.add(id);
        }
      }
    }
    const prevAbsorbed = baseAbsorbed.get(baseKey);
    for (const id of nextAbsorbed) {
      if (!prevAbsorbed?.has(id)) {
        const standalone = read(id);
        const standaloneKey = standalone ? entryKey(standalone) : id;
        if (state.repliesByID[standaloneKey]) {
          group(standaloneKey, []);
          recordsDirty = true;
        }
        absorbedBy.set(id, baseKey);
      }
    }
    const nextKeys = runs.map((run) => run.key);
    const kept = new Set(nextKeys);
    for (const oldKey of oldKeys) {
      if (!kept.has(oldKey)) group(oldKey, []);
    }
    turnRunKeys.set(baseKey, nextKeys);
    for (let index = 0; index < runs.length; index++) {
      const run = runs[index];
      const isTailRun = index === runs.length - 1;
      const existingReply = state.repliesByID[run.key];
      const existing = existingReply?.messageIDs;
      const sameIDs = !!existing && existing.length === run.ids.length &&
        existing.every((id, i) => id === run.ids[i]);
      const memberChanged = changed && run.ids.includes(changed.id)
        ? changed
        : undefined;
      const tailChanged = existingReply?.isTailRun !== isTailRun;
      if (sameIDs && !memberChanged && !reordered && !tailChanged) continue;
      group(
        run.key,
        sameIDs ? existing : run.ids,
        memberChanged,
        reordered,
        isTailRun,
      );
    }
    releaseAbsorbed(baseKey, nextAbsorbed);
    if (nextAbsorbed.size) baseAbsorbed.set(baseKey, nextAbsorbed);
    else baseAbsorbed.delete(baseKey);
  };
  const indexParts = (message: Message) => {
    clearHelper(message.id);
    for (const part of message.parts) helperPart(message.id, part.id, part);
    parts.set(
      message.id,
      new Map(message.parts.map((part, i) => [part.id, i])),
    );
  };
  // Native message or part evidence proves delivery and ends provisional tail
  // placement; a later native message refines chronology with sourceOrder.
  // Decorations and derived clocks establish neither.
  const put = (
    message: Message,
    preservePartIndex = false,
    evidence?: "message" | "part",
  ) => {
    // A stored handoff deferral was a wait, never a failure card, from any
    // page, reload or live update (addendum 7).
    if (storedHandoffDeferral(message)) return;
    const send = sends.get(message.id);
    if (isIncompletePromptHeader(message, send)) return;
    const promoted = shouldDemoteProvisional(evidence, send?.phase) &&
      provisional.delete(message.id);
    if (send && evidence && message.role === "user") {
      if (send.phase !== "committed") {
        sends.set(message.id, {
          ...send,
          phase: "committed",
          feedback: undefined,
          retry: undefined,
        });
      }
      if (!message.parts.length && localParts.has(message.id)) {
        message = { ...message, parts: send.message.parts };
      }
    }
    const previous = read(message.id),
      oldKey = previous && entryKey(previous),
      key = entryKey(message);
    if (
      previous && !promoted &&
      state.repliesByID[oldKey!]?.send === sends.get(message.id) &&
      sameMessage(previous, message)
    ) return;
    if (previous && !preservePartIndex && previous.parts !== message.parts) {
      message = retainParts(previous, message);
    }
    witnesses.delete(message.id);
    if (parked.has(message.id)) {
      state.messagesByID[message.id] = message;
      if (!preservePartIndex && previous?.parts !== message.parts) {
        indexParts(message);
      }
      return;
    }
    if (!replacing && !previous) {
      const last = provisional.has(message.id)
        ? read(state.messageIDs.at(-1) ?? "")
        : nativeTail();
      if (last && compareProjected(last, message) < 0) state.appendRevision++;
    }
    if (previous?.role === "context" || message.role === "context") {
      recordsDirty = true;
    }
    const wasReply = !!oldKey?.startsWith("reply:");
    const isReply = key.startsWith("reply:");
    const ownerBase = absorbedBy.get(message.id);
    const wasInTurnActivity = !!previous && !wasReply &&
      isInTurnActivityRecord(previous);
    const isInTurnActivity = !isReply && isInTurnActivityRecord(message);
    const wasContextBoundary = !!previous && previous.role === "context" &&
      !wasReply && !isSameTurnContinuationContext(previous) &&
      !wasInTurnActivity;
    const isContextBoundary = message.role === "context" && !isReply &&
      !isSameTurnContinuationContext(message) && !isInTurnActivity;
    const boundaryChanged = wasContextBoundary !== isContextBoundary ||
      wasInTurnActivity !== isInTurnActivity;
    const reordered = promoted || !previous ||
      previous.sourceOrder !== message.sourceOrder ||
      inboxRank(previous) !== inboxRank(message) ||
      compare(previous, message) !== 0;
    const oldIndex = previous && (wasContextBoundary || wasInTurnActivity) &&
        (reordered || boundaryChanged)
      ? indexInOrder(message.id)
      : -1;
    const oldLeft = oldIndex >= 0 ? neighborReplyBase(oldIndex, -1) : undefined;
    const oldRight = oldIndex >= 0 ? neighborReplyBase(oldIndex, 1) : undefined;
    header(previous, message, promoted);
    state.messagesByID[message.id] = message;
    if (!preservePartIndex && previous?.parts !== message.parts) {
      indexParts(message);
    }
    const segment = segmentByID.get(message.id);
    const agent = message.role === "assistant"
      ? normalizedReplyAgent(message.agent)
      : undefined;
    const model = message.role === "assistant" ? message.model : undefined;
    const time = message.role === "assistant" ? message.time : undefined;
    const created = message.time.created;
    const turnID = message.role === "assistant"
      ? message.replyTo ?? message.id
      : undefined;
    if (
      segment?.parts !== message.parts || segment?.agent !== agent ||
      segment?.time !== time || segment?.model !== model ||
      segment?.turnID !== turnID || segment?.created !== created
    ) {
      segmentByID.set(message.id, {
        messageID: message.id,
        turnID,
        parts: message.parts,
        agent,
        model,
        time,
        created,
      });
    }
    if (previous && !reordered && oldKey === key && !boundaryChanged) {
      const activeKey = locations.get(message.id)?.key ?? key;
      const activeReply = state.repliesByID[activeKey];
      const ids = activeReply?.messageIDs ?? [];
      group(activeKey, ids, message, false, activeReply?.isTailRun);
      updateRun(previous, message);
      detached = undefined;
      return;
    }
    if (reordered) {
      state.messageIDs = insert(
        state.messageIDs.filter((id) => id !== message.id),
        message.id,
        read,
        compareProjected,
        pendingRank,
      );
    }
    const affectedBases = new Set<string>();
    if (ownerBase) affectedBases.add(ownerBase);
    if (wasReply && (oldKey !== key || reordered)) {
      const filtered = (turnMembers.get(oldKey!) ?? []).filter((id) =>
        id !== message.id
      );
      if (filtered.length) turnMembers.set(oldKey!, filtered);
      else turnMembers.delete(oldKey!);
      affectedBases.add(oldKey!);
    }
    if (isReply) {
      const existing = turnMembers.get(key) ?? [];
      turnMembers.set(
        key,
        insert(
          existing.filter((id) => id !== message.id),
          message.id,
          read,
          compareProjected,
          pendingRank,
        ),
      );
      affectedBases.add(key);
    }
    if (oldLeft && oldLeft === oldRight && (reordered || boundaryChanged)) {
      affectedBases.add(oldLeft);
    }
    if (isContextBoundary || isInTurnActivity) {
      const newIndex = indexInOrder(message.id);
      const newLeft = newIndex >= 0
        ? neighborReplyBase(newIndex, -1)
        : undefined;
      const newRight = newIndex >= 0
        ? neighborReplyBase(newIndex, 1)
        : undefined;
      if (newLeft && newLeft === newRight) affectedBases.add(newLeft);
    }
    if (!wasReply && oldKey && oldKey !== key && state.repliesByID[oldKey]) {
      group(
        oldKey,
        state.repliesByID[oldKey].messageIDs.filter((id) => id !== message.id),
      );
    }
    const causalKeys = message.role === "user" && reordered
      ? (turnRunKeys.get(`reply:${message.id}`) ??
        (state.repliesByID[`reply:${message.id}`]
          ? [`reply:${message.id}`]
          : []))
      : [];
    // Its effective position changes with the prompt. Remove it before binary
    // insertion so the remaining group order is still a sorted search space.
    if (causalKeys.length) {
      const removed = new Set(causalKeys);
      state.replyIDs = state.replyIDs.filter((id) => !removed.has(id));
    }
    for (const base of affectedBases) {
      syncReplyRuns(
        base,
        base === key || absorbedBy.get(message.id) === base
          ? message
          : undefined,
        reordered,
      );
    }
    if (!isReply && !absorbedBy.has(message.id)) {
      const ids = state.repliesByID[key]?.messageIDs ?? [];
      const location = locations.get(message.id);
      group(
        key,
        location?.key === key && !reordered
          ? ids
          : insert(ids.filter((id) => id !== message.id), message.id, read),
        message,
        reordered,
        true,
      );
    }
    updateRun(previous, message);
    // An earlier failure may already refer to this still-queued prompt. Only
    // reposition its one reply group, never traverse historical messages.
    for (const causalKey of causalKeys) {
      if (state.repliesByID[causalKey]) orderGroup(causalKey);
    }
    detached = undefined;
  };
  const remove = (id: string) => {
    const previous = read(id);
    if (!previous) return;
    witnesses.delete(id);
    if (parked.delete(id)) {
      delete state.messagesByID[id];
      parts.delete(id);
      clearHelper(id);
      return;
    }
    if (previous.role === "context") recordsDirty = true;
    header(previous, undefined, false);
    const key = entryKey(previous);
    const isReply = key.startsWith("reply:");
    const ownerBase = absorbedBy.get(id);
    const isContextBoundary = previous.role === "context" && !isReply &&
      !isSameTurnContinuationContext(previous) &&
      !isInTurnActivityRecord(previous);
    const oldIndex = isContextBoundary ? indexInOrder(id) : -1;
    const left = oldIndex >= 0 ? neighborReplyBase(oldIndex, -1) : undefined;
    const right = oldIndex >= 0 ? neighborReplyBase(oldIndex, 1) : undefined;
    const causalKeys = previous.role === "user"
      ? (turnRunKeys.get(`reply:${id}`) ??
        (state.repliesByID[`reply:${id}`] ? [`reply:${id}`] : []))
      : [];
    if (causalKeys.length) {
      const removed = new Set(causalKeys);
      state.replyIDs = state.replyIDs.filter((k) => !removed.has(k));
    }
    if (ownerBase) {
      absorbedBy.delete(id);
      baseAbsorbed.get(ownerBase)?.delete(id);
    }
    delete state.messagesByID[id];
    parts.delete(id);
    clearHelper(id);
    segmentByID.delete(id);
    locations.delete(id);
    state.messageIDs = state.messageIDs.filter((k) => k !== id);
    if (isReply) {
      const filtered = (turnMembers.get(key) ?? []).filter((m) => m !== id);
      if (filtered.length) turnMembers.set(key, filtered);
      else turnMembers.delete(key);
      syncReplyRuns(key);
    } else if (ownerBase) {
      syncReplyRuns(ownerBase);
    } else {
      if (state.repliesByID[key]) {
        group(key, state.repliesByID[key].messageIDs.filter((k) => k !== id));
      }
      if (left && left === right) syncReplyRuns(left);
    }
    updateRun(previous, undefined);
    for (const causalKey of causalKeys) {
      if (state.repliesByID[causalKey]) orderGroup(causalKey);
    }
    detached = undefined;
  };
  const demoteCommittedProvisionals = (): boolean => {
    let demoted = false;
    for (const id of [...provisional.keys()]) {
      if (!shouldDemoteProvisional(undefined, sends.get(id)?.phase)) continue;
      const existing = read(id);
      if (!existing || parked.has(id)) {
        provisional.delete(id);
        continue;
      }
      put(existing, true, "message");
      demoted = true;
    }
    return demoted;
  };
  const merge = (message: Message) => {
    if (parked.has(message.id)) remove(message.id);
    if (!read(message.id) || sends.has(message.id)) {
      put(message, false, "message");
    }
  };
  const owner = {
    state,
    pendingSends: () =>
      [...sends.values()].filter((send) => send.phase !== "committed"),
    entry(messageID: string) {
      return state.repliesByID[locations.get(messageID)?.key ?? messageID];
    },
    committed(messageID: string) {
      return !!read(messageID) &&
        (!sends.has(messageID) || sends.get(messageID)?.phase === "committed");
    },
    materialized: (id: string) => !!read(id) && !parked.has(id),
    started(messageID: string) {
      if (answers.has(messageID)) return true;
      const position = userOrder.indexOf(messageID);
      return position >= 0 &&
        userOrder.slice(position + 1).some((id) => answers.has(id));
    },
    startedExact(messageID: string) {
      return answers.has(messageID);
    },
    finished(messageID: string) {
      const keys = turnRunKeys.get(`reply:${messageID}`);
      const reply = state.repliesByID[keys?.at(-1) ?? `reply:${messageID}`]
        ?.message;
      return reply?.role === "assistant" && isAssistantTerminal(reply);
    },
    releaseCommittedSends() {
      const demoted = demoteCommittedProvisionals();
      for (const [id, send] of [...sends]) {
        if (send.phase !== "committed") continue;
        sends.delete(id);
        localParts.delete(id);
      }
      if (demoted) queues();
    },
    cancelSend(messageID: string, withdrawn = false) {
      const send = sends.get(messageID);
      if (!withdrawn && (!send || send.phase === "committed")) return;
      remove(messageID);
      sends.delete(messageID);
      provisional.delete(messageID);
      localParts.delete(messageID);
      queues();
    },
    send(value: PendingSend) {
      const { id } = value.message;
      const known = sends.get(id);
      // Native evidence wins over late acknowledgement, timeout and rejection.
      if (known?.phase === "committed" || (!known && read(id))) return;
      if (value.phase !== "committed" && !provisional.has(id)) {
        provisional.set(id, sendRank++);
      }
      // Older checkpoints stamped their provisional position into sourceOrder.
      const { sourceOrder: _, ...message } = value.message;
      value = { ...value, message };
      sends.set(id, value);
      localParts.add(id);
      put(value.message);
      queues();
    },
    insertion(
      kind: TranscriptInsertion["kind"],
      messages: readonly string[],
    ): (revision: number) => TranscriptInsertion | undefined {
      const fresh = messages.filter((id) => !read(id));
      if (!fresh.length) return () => undefined;
      const before = state.records;
      const promptID = kind === "live-commit"
        ? state.messageIDs.findLast((id) => isRealPrompt(read(id)))
        : undefined;
      const prompt = promptID && locations.get(promptID)?.key;
      return (revision) => {
        const after = state.records;
        if (after === before) return;
        const order = new Map(after.keys.map((key, i) => [key, i]));
        const seen = new Set(before.keys);
        const sources = new Set(fresh);
        const rows = [
          ...new Set(fresh.flatMap((id) => {
            const reply = locations.get(id)?.key;
            const row = reply && (after.owners[reply] ?? reply);
            if (!row || seen.has(row) || !order.has(row)) return [];
            // A regrouped row containing an old body is not an insertion.
            const members = after.groups[row]?.members ?? [row];
            if (
              !members.every((key) =>
                state.repliesByID[key]?.messageIDs.every((id) =>
                  sources.has(id)
                )
              )
            ) return [];
            return [row];
          })),
        ];
        if (kind === "older-page") {
          if (rows.length) return { kind, revision, rows };
          return;
        }
        if (!prompt || !promptID || locations.get(promptID)?.key !== prompt) {
          return;
        }
        const at = order.get(prompt);
        if (at === undefined || !seen.has(prompt)) return;
        const prefix = rows.filter((row) => order.get(row)! < at);
        if (prefix.length) return { kind, revision, prompt, rows: prefix };
      };
    },
    boundary: (turnID: string) => boundaries.get(turnID),
    messages: (): Message[] => detached ??= state.messageIDs.map(read),
    usesMetadata: (ids: ReadonlySet<string>) => {
      for (const id of ids) if (helperChildren.has(id)) return true;
      return false;
    },
    reset(
      messages: readonly Message[],
      source?: { sameSource: boolean; keepParked: boolean },
    ) {
      const previous = state.messagesByID;
      const inactive = source?.keepParked ? [...parked] : [];
      const last = nativeTail();
      state.messageIDs = [];
      state.messagesByID = dictionary<Message>();
      state.replyIDs = [];
      state.repliesByID = dictionary<TranscriptReply>();
      state.queuedIDs = new Set();
      state.queuedInboxIDs = new Set();
      gaps = [];
      recordOrder = undefined;
      recordsDirty = true;
      parts.clear();
      witnesses.clear();
      parked.clear();
      helperLinks.clear();
      helperChildren.clear();
      boundaries.clear();
      lastHeaders.clear();
      assistantHeaders.clear();
      turnMembers.clear();
      turnRunKeys.clear();
      absorbedBy.clear();
      baseAbsorbed.clear();
      segmentByID.clear();
      locations.clear();
      partReads.clear();
      answers.clear();
      runObservations.clear();
      userClocks.clear();
      unfinishedClocks.clear();
      pendingTurns.clear();
      pendingUsers.clear();
      touched.clear();
      userOrder = [];
      unfinishedOrder = [];
      detached = undefined;
      replacing = true;
      try {
        for (const message of messages) {
          put(
            source?.sameSource === false
              ? message
              : retainStreamMessage(previous[message.id], message),
            false,
            "message",
          );
        }
        for (const id of inactive) {
          if (!read(id)) {
            parked.add(id);
            state.messagesByID[id] = previous[id];
            indexParts(previous[id]);
          }
        }
        for (const send of sends.values()) {
          if (send.phase !== "committed" && !read(send.message.id)) {
            put(send.message);
          } else if (send.phase === "committed" && !read(send.message.id)) {
            sends.delete(send.message.id);
            provisional.delete(send.message.id);
            localParts.delete(send.message.id);
          }
        }
      } finally {
        replacing = false;
      }
      const next = nativeTail();
      if (last && next && !previous[next.id] && compare(last, next) < 0) {
        state.appendRevision++;
      }
      queues();
    },
    reconcile(
      messages: readonly Message[],
      source?: Pick<MessagePage, "clock" | "revisions">,
    ) {
      demoteCommittedProvisionals();
      for (const message of messages) {
        const { id } = message;
        const previous = read(id), known = witnesses.get(id);
        const epoch = source?.clock.epoch, revision = source?.revisions?.[id];
        const equal = previous && inboxRank(previous) === inboxRank(message) &&
          (known && known.epoch === epoch &&
              known.revision === revision || sameMessage(previous, message));
        const next = equal ? previous : retainStreamMessage(previous, message);
        const body = !equal && previous ? retainParts(previous, next) : next;
        if (parked.has(id)) merge(body);
        else if (!equal || provisional.has(id)) put(body, false, "message");
        if (epoch !== undefined && revision !== undefined) {
          witnesses.set(id, { epoch, revision });
        }
      }
      queues();
    },
    merge(messages: readonly Message[]) {
      for (const message of messages) merge(message);
      queues();
    },
    retain(ids: Set<string>) {
      for (const id of [...state.messageIDs, ...parked]) {
        if (
          !ids.has(id) &&
          (!sends.has(id) || sends.get(id)?.phase === "committed")
        ) {
          remove(id);
          sends.delete(id);
          provisional.delete(id);
          localParts.delete(id);
        }
      }
      queues();
    },
    park(ids: readonly string[]) {
      for (const id of ids) {
        const message = read(id);
        if (!message || parked.has(id)) continue;
        remove(id);
        parked.add(id);
        state.messagesByID[id] = message;
        indexParts(message);
      }
      queues();
    },
    gaps(values: readonly CoverageGap[]) {
      gaps = values;
      recordsDirty = true;
      queues();
    },
    boundaries(values: readonly ReplyBoundary[]) {
      for (const value of values) {
        boundaries.set(value.turnID, value);
        const key = `reply:${value.turnID}`, reply = state.repliesByID[key];
        if (reply) {
          const knownLast = value.lastID && read(value.lastID),
            last = lastHeaders.get(key);
          const firstID = value.firstID ?? reply.firstID;
          const lastID = knownLast && last && compare(last, knownLast) > 0
            ? last.id
            : value.lastID ?? reply.lastID;
          if (firstID !== reply.firstID || lastID !== reply.lastID) {
            state.repliesByID[key] = { ...reply, firstID, lastID };
          }
        }
      }
    },
    busy(value: boolean) {
      const changed = busy !== value;
      if (busy !== value) {
        busy = value;
        for (const id of pendingUsers) touched.add(id);
        if (value) {
          const current = userOrder.at(-1);
          if (current !== undefined) touched.add(current);
          for (const id of pendingTurns) touched.add(id);
          for (let i = userAfter(boundary()); i < userOrder.length; i++) {
            if (!answers.has(userOrder[i])) touched.add(userOrder[i]);
          }
        }
        queues();
      }
      return changed;
    },
    apply(op: ContentOp): boolean {
      if (op.op === "agent.colors") {
        for (const id of state.messageIDs) {
          const message = read(id);
          if (message.role === "context") continue;
          put({
            ...message,
            agentColor: message.agent === undefined
              ? undefined
              : op.colors[message.agent],
          });
        }
        updateTurnPathCollapse();
        return true;
      }
      const retired = op.op === "message.remove"
        ? op.messageID
        : op.op === "message.upsert" && storedHandoffDeferral(op.message)
        ? op.message.id
        : undefined;
      if (retired !== undefined) {
        records.retire(retired);
        remove(retired);
        queues();
        return true;
      }
      if (
        op.op !== "message.upsert" && op.op !== "part.upsert" &&
        op.op !== "part.remove" && op.op !== "part.blocks" &&
        op.op !== "task.progress" && op.op !== "message.clock"
      ) return false;
      const id = op.op === "message.upsert" ? op.message.id : op.messageID;
      let previous = read(id);
      if (op.op === "part.upsert" && localParts.has(id)) {
        localParts.delete(id);
        if (previous) previous = { ...previous, parts: [] };
        parts.delete(id);
      }
      const slot = op.op === "message.upsert" || op.op === "message.clock"
        ? undefined
        : parts.get(id)?.get(
          op.op === "part.upsert" ? op.part.id : op.partID,
        ) ?? -1;
      const next = reduceMessage(previous, op, slot);
      if (next && next !== previous) {
        if (op.op === "part.upsert") helperPart(id, op.part.id, op.part);
        put(
          next,
          op.op === "part.blocks" || op.op === "task.progress" ||
            (op.op === "part.upsert" && slot !== undefined && slot >= 0),
          op.op === "message.upsert"
            ? "message"
            : op.op === "part.upsert" || op.op === "part.blocks"
            ? "part"
            : undefined,
        );
        queues();
      }
      return true;
    },
    helpers(
      read: (id: string) => import("@otk/protocol").HelperSummary | undefined,
    ): boolean {
      let changed = false;
      for (const [messageID, links] of helperLinks) {
        for (const [partID, childSessionID] of links) {
          const summary = read(childSessionID);
          if (!summary) continue;
          const previous = state.messagesByID[messageID];
          const next = reduceMessage(previous, {
            op: "task.progress",
            messageID,
            partID,
            childSessionID,
            summary,
          }, parts.get(messageID)?.get(partID));
          if (next && next !== previous) {
            put(next, true);
            changed = true;
          }
        }
      }
      updateTurnPathCollapse();
      return changed;
    },
  };
  return owner;
}

/** Static presentation for an explicitly detached window, never live writes. */
export function projectTranscript(
  messages: readonly Message[],
  options: { busy?: boolean; boundaries?: readonly ReplyBoundary[] } = {},
): TranscriptProjectionState {
  const owner = createTranscriptProjection();
  owner.reset(messages);
  if (options.busy) owner.busy(true);
  if (options.boundaries) owner.boundaries(options.boundaries);
  return owner.state;
}
/** Detached multi-session compatibility input stays partitioned by session identity. */
export function projectReplies(
  messages: readonly Message[],
  busy = false,
): TranscriptReply[] {
  const sessions = new Map<string, Message[]>();
  const positions = new Map(
    messages.map((
      message,
      index,
    ) => [JSON.stringify([message.sessionID, message.id]), index]),
  );
  for (const message of messages) {
    let items = sessions.get(message.sessionID);
    if (!items) sessions.set(message.sessionID, items = []);
    items.push(message);
  }
  return [...sessions.values()].flatMap((items) => {
    const owner = createTranscriptProjection();
    owner.reset(items);
    owner.busy(busy);
    return owner.state.replyIDs.map((id) => owner.state.repliesByID[id]);
  }).sort((a, b) =>
    positions.get(JSON.stringify([a.message.sessionID, a.message.id]))! -
    positions.get(JSON.stringify([b.message.sessionID, b.message.id]))!
  );
}
