// SPDX-License-Identifier: LGPL-3.0-only
import { isAssistantTerminal } from "@otk/protocol";
import type { ActivityGroup } from "./activity-spans.ts";
import { countLabel } from "./count.ts";
import { segmentDuration } from "./format.ts";
import {
  isRunAttemptRecord,
  passiveRecord,
  workLogBookkeeping,
} from "./record-folds.ts";
import { toolFailure } from "./tool-failure.ts";
import type { TranscriptAnchor } from "./transcript-interaction.ts";
import type { TranscriptReply } from "./transcript-projection.ts";
import {
  permissionStopKind,
  projectIntervalStops,
  type TurnPathKind,
  type TurnPathStop,
} from "./turn-path.ts";
import type { WindowAnchor } from "./window.ts";

const badgeKinds = [
  ["skill", "skill load"],
  ["permission-allowed", "allowed permission"],
  ["permission-rejected", "rejected permission"],
  ["permission-pending", "pending permission"],
  ["tool", "tool stop"],
  ["error", "error"],
  ["finish", "milestone"],
  ["event", "event"],
] as const;
type BadgeKind = typeof badgeKinds[number][0];
type StopFact =
  & Pick<
    TurnPathStop,
    | "kind"
    | "occurrenceCount"
    | "skills"
    | "records"
    | "toolDetails"
    | "completion"
  >
  & Partial<Pick<TurnPathStop, "label" | "detail">>;

export type ProgressiveStopFact =
  & Pick<
    TurnPathStop,
    | "kind"
    | "occurrenceCount"
    | "skills"
    | "skill"
    | "records"
    | "toolDetails"
    | "completion"
    | "executionState"
  >
  & { id?: string };

export interface ProgressiveStepFold<
  T extends ProgressiveStopFact = TurnPathStop,
> {
  kind: "fold";
  /** Stable disclosure key so an expanded live fold stays open as steps accrue
   * and when the turn settles. */
  key: string;
  stops: T[];
}

export interface ProgressiveStepVisible<
  T extends ProgressiveStopFact = TurnPathStop,
> {
  kind: "visible";
  stops: T[];
}

export type ProgressiveStepSegment<
  T extends ProgressiveStopFact = TurnPathStop,
> = ProgressiveStepFold<T> | ProgressiveStepVisible<T>;

export interface ProgressiveTurnSteps<
  T extends ProgressiveStopFact = TurnPathStop,
> {
  segments: ProgressiveStepSegment<T>[];
  completedPrefix: T[];
  liveTail: T[];
}

export interface TurnPathBadge {
  kind: BadgeKind;
  count: number;
  label: string;
  details?: string;
}

export function turnPathStopCount(
  stop: Pick<
    TurnPathStop,
    "kind" | "occurrenceCount" | "skills" | "records" | "toolDetails"
  >,
): number {
  if (
    stop.occurrenceCount !== undefined &&
    Number.isSafeInteger(stop.occurrenceCount) &&
    stop.occurrenceCount > 0
  ) {
    return stop.occurrenceCount;
  }
  return Math.max(
    1,
    stop.skills?.length ?? 0,
    stop.records?.length ?? 0,
    stop.toolDetails?.length ?? 0,
  );
}

/** Whether a stop is active/pending or a failure/rejection breakout that must
 * remain visible outside progressive live folds. */
export function isStopFoldBreakout(
  stop: Pick<TurnPathStop, "kind" | "executionState" | "skill" | "skills">,
): boolean {
  if (stop.executionState === "live" || stop.executionState === "failed") {
    return true;
  }
  if (
    stop.kind === "error" && stop.executionState !== "completed" ||
    stop.kind === "permission-pending" ||
    stop.kind === "permission-rejected"
  ) {
    return true;
  }
  if (stop.skill?.status === "running" || stop.skill?.status === "pending") {
    return true;
  }
  if (
    stop.skills?.some((s) => s.status === "running" || s.status === "pending")
  ) {
    return true;
  }
  return false;
}

function isLiveActiveStop(
  stop: Pick<TurnPathStop, "kind" | "executionState" | "skill" | "skills">,
): boolean {
  return stop.executionState === "live" ||
    stop.kind === "permission-pending" ||
    stop.skill?.status === "running" ||
    stop.skill?.status === "pending" ||
    !!stop.skills?.some((s) =>
      s.status === "running" || s.status === "pending"
    );
}

function countNonCompletionStops(stops: readonly StopFact[]): number {
  return stops.reduce(
    (count, stop) => count + (stop.completion ? 0 : turnPathStopCount(stop)),
    0,
  );
}

/** Partition a turn's stops into folded finished stretches and visible active /
 * breakout stops. When settled, folds the whole run under `owner` once the
 * underlying item count reaches >= 2. While running, folds every finished
 * stretch (>= 2 underlying items) around breakouts with stable disclosure keys
 * (`owner` for the leading stretch, `${owner}:after:${breakoutID}` after a
 * breakout) while keeping active/pending/error stops (or the single most-recent
 * stop between model calls) visible. */
export function partitionProgressiveTurnSteps<
  T extends ProgressiveStopFact,
>(
  stops: readonly T[],
  settled: boolean,
  owner = "steps",
): ProgressiveTurnSteps<T> {
  if (!stops.length) {
    return { segments: [], completedPrefix: [], liveTail: [] };
  }
  if (settled) {
    if (shouldCompactTurnSteps(true, stops)) {
      const all = [...stops];
      return {
        segments: [{ kind: "fold", key: owner, stops: all }],
        completedPrefix: all,
        liveTail: [],
      };
    }
    const all = [...stops];
    return {
      segments: [{ kind: "visible", stops: all }],
      completedPrefix: [],
      liveTail: all,
    };
  }
  const hasLiveStop = stops.some(isLiveActiveStop);
  const foldableLimit = !hasLiveStop &&
      !isStopFoldBreakout(stops[stops.length - 1])
    ? stops.length - 1
    : stops.length;
  const segments: ProgressiveStepSegment<T>[] = [];
  const pushVisible = (items: readonly T[]) => {
    const previous = segments.at(-1);
    if (previous?.kind === "visible") previous.stops.push(...items);
    else segments.push({ kind: "visible", stops: [...items] });
  };
  for (let index = 0; index < stops.length;) {
    if (index < foldableLimit && !isStopFoldBreakout(stops[index])) {
      const start = index;
      while (index < foldableLimit && !isStopFoldBreakout(stops[index])) {
        index++;
      }
      const stretch = stops.slice(start, index);
      if (countNonCompletionStops(stretch) >= 2) {
        const key = start === 0
          ? owner
          : `${owner}:after:${stops[start - 1].id ?? start}`;
        segments.push({ kind: "fold", key, stops: stretch });
      } else {
        pushVisible(stretch);
      }
    } else {
      pushVisible([stops[index]]);
      index++;
    }
  }
  const completedPrefix = segments[0]?.kind === "fold" ? segments[0].stops : [];
  const liveTail = segments[0]?.kind === "fold"
    ? segments.slice(1).flatMap((segment) => segment.stops)
    : [...stops];
  return { segments, completedPrefix, liveTail };
}

/** Gate `No text beyond tool calls.` strictly to settled tail runs with no
 * prose, end-content, progress, or recovery. Never shown while running or on
 * intermediate split slices. */
export function shouldShowEmptyProsePlaceholder(input: {
  hasTurnPath: boolean;
  settled: boolean;
  isTailRun: boolean;
  streaming: boolean;
  progress: boolean;
  hasMessageBody: boolean;
  hasEndContent: boolean;
  hasRecovery: boolean;
  hasActivity: boolean;
}): boolean {
  if (
    !input.hasTurnPath ||
    !input.settled ||
    !input.isTailRun ||
    input.streaming ||
    input.progress ||
    input.hasMessageBody ||
    input.hasEndContent ||
    input.hasRecovery
  ) {
    return false;
  }
  return input.hasActivity;
}

/** Gate the entire reply row (including its spine dot) so live tool-only turns,
 * intermediate split slices without prose, and folded settled silent turns
 * never render an empty blank reply row. */
export function shouldShowReplyRow(input: {
  hasTurnPath: boolean;
  hasMessageBody: boolean;
  hasEndContent: boolean;
  progress: boolean;
  hasRecovery: boolean;
  showEmptyProsePlaceholder: boolean;
  hasFoldedSteps: boolean;
  hasAnySteps: boolean;
}): boolean {
  if (
    input.hasEndContent && !input.hasMessageBody && !input.progress &&
    !input.hasRecovery
  ) {
    return false;
  }
  if (!input.hasTurnPath) return true;
  if (
    !input.hasMessageBody && !input.progress && !input.hasRecovery &&
    !input.showEmptyProsePlaceholder && input.hasAnySteps
  ) {
    return false;
  }
  return !input.showEmptyProsePlaceholder || !input.hasFoldedSteps;
}

export function aggregateTurnPathBadges(
  stops: Iterable<StopFact>,
): TurnPathBadge[] {
  const counts = new Map<TurnPathKind, number>();
  const errors = new Set<string>();
  for (const stop of stops) {
    if (stop.completion) continue;
    counts.set(
      stop.kind,
      (counts.get(stop.kind) ?? 0) + turnPathStopCount(stop),
    );
    if (stop.kind === "error" && stop.label) {
      errors.add(stop.detail ? `${stop.label} - ${stop.detail}` : stop.label);
    }
  }
  return badgeKinds.flatMap(([kind, noun]) => {
    const count = counts.get(kind);
    return count
      ? [{
        kind,
        count,
        label: countLabel(count, noun),
        ...(kind === "error" && errors.size
          ? { details: [...errors].join("\n") }
          : {}),
      }]
      : [];
  });
}

interface ReplyCollapseFacts {
  actions: number;
  errors: number;
  live: boolean;
  hasProse: boolean;
  hasQuestion: boolean;
  stops: StopFact[];
}

/** Read native work facts without a view, work panel, or presentation settings. */
export function summarizeReplyCollapseFacts(
  segments: readonly TranscriptReply["segments"][number][],
): ReplyCollapseFacts {
  const facts: ReplyCollapseFacts = {
    actions: 0,
    errors: 0,
    live: false,
    hasProse: false,
    hasQuestion: false,
    stops: [],
  };
  for (const { parts } of segments) {
    for (const part of parts) {
      if (workLogBookkeeping(part) || isRunAttemptRecord(part)) continue;
      if (part.kind === "text") facts.hasProse = true;
      if (part.kind === "tool") {
        if (part.call.tool === "question") facts.hasQuestion = true;
        const status: string = part.call.status;
        const failed = !!toolFailure(part.call);
        facts.live ||= status === "running" || status === "pending" ||
          status === "streaming";
        facts.actions++;
        if (failed) facts.errors++;
        facts.stops.push({
          kind: failed
            ? "error"
            : part.call.tool === "skill"
            ? "skill"
            : "tool",
        });
      } else if (part.kind === "external") {
        const activity = part.activity;
        const state = activity?.state?.facts;
        const failed = !!part.failure || activity?.tone === "error";
        if (!failed && (!activity || passiveRecord(activity))) continue;
        facts.live ||= !!state && (state.active || !state.terminal);
        facts.actions++;
        if (failed) facts.errors++;
        const summaryKind = activity?.summary?.kind;
        facts.stops.push({
          kind: failed
            ? "error"
            : summaryKind === "permission" && activity
            ? permissionStopKind(activity)
            : summaryKind === "skill"
            ? "skill"
            : summaryKind === "subagent" || summaryKind === "shell"
            ? "finish"
            : "event",
        });
      }
    }
  }
  return facts;
}

function isLiveRun(runStatus: TranscriptReply["runStatus"]): boolean {
  return runStatus?.state === "running" || runStatus?.state === "retrying";
}

function isFailedRun(
  reply: Pick<TranscriptReply, "message" | "runStatus">,
): boolean {
  return reply.runStatus?.state === "failed" ||
    (reply.message.role === "assistant" && !!reply.message.error);
}

export function isReplyTurnSettled(
  reply: Pick<TranscriptReply, "message" | "pending" | "runStatus">,
  live: boolean,
): boolean {
  return isAssistantTerminal(reply.message) && !reply.pending && !live &&
    !isLiveRun(reply.runStatus);
}

export function isCollapsibleSilentTurn(
  reply: TranscriptReply,
  facts: ReplyCollapseFacts = summarizeReplyCollapseFacts(reply.segments),
): boolean {
  return isReplyTurnSettled(reply, facts.live) && !isFailedRun(reply) &&
    facts.actions > 0 && !facts.hasProse && !facts.hasQuestion;
}

export function shouldCompactTurnSteps(
  settled: boolean,
  stops: readonly StopFact[],
): boolean {
  return settled && stops.reduce(
        (count, stop) =>
          count + (stop.completion ? 0 : turnPathStopCount(stop)),
        0,
      ) >= 2;
}

export function isFoldableIntervalRow(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
  stops: readonly TurnPathStop[] = projectIntervalStops(group, replies),
): boolean {
  return !!group.interval && !group.silent && !group.breakouts?.length &&
    stops.length > 0 &&
    stops.every(({ kind, completion }) =>
      completion || kind === "permission-allowed" || kind === "finish" ||
      kind === "skill" || kind === "event"
    ) &&
    group.members.every((key) => {
      const reply = replies[key];
      return reply && !reply.pending && !isLiveRun(reply.runStatus) &&
        (reply.message.role !== "assistant" ||
          isAssistantTerminal(reply.message)) &&
        !reply.segments.some(({ parts }) =>
          parts.some((part) => {
            const state = part.kind === "external" && part.activity?.state;
            return state && (state.facts.active || !state.facts.terminal);
          })
        );
    });
}

interface UsageFacts {
  durationMs?: number;
  cost?: number;
}

export function silentTurnOwnUsage(reply: TranscriptReply): UsageFacts {
  let durationMs: number | undefined;
  for (const { time } of reply.segments) {
    const duration = segmentDuration({
      start: time?.created,
      end: time?.completed,
    });
    if (duration !== undefined) durationMs = (durationMs ?? 0) + duration;
  }
  const { message } = reply;
  if (message.role !== "assistant") return { durationMs };
  // Segments carry time but no cost. The digest belongs to the whole turn.
  return {
    durationMs: durationMs ?? segmentDuration({
      start: message.time.created,
      end: message.time.completed,
    }),
    cost: message.cost !== null && Number.isFinite(message.cost)
      ? message.cost
      : undefined,
  };
}

export interface SilentTurn extends UsageFacts {
  key: string;
  rowKeys: readonly string[];
  startedAt: number;
  actions: number;
  errors: number;
  badges: readonly TurnPathBadge[];
}

export interface SilentTurnFold extends UsageFacts {
  key: string;
  turns: readonly SilentTurn[];
  actions: number;
  errors: number;
  badges: readonly TurnPathBadge[];
}

export interface FoldMember {
  fold: SilentTurnFold;
  turn: SilentTurn;
}

export interface TurnPathCollapseState {
  keys: readonly string[];
  folds: ReadonlyMap<string, SilentTurnFold>;
  members: ReadonlyMap<string, FoldMember>;
  compactedIntervals: ReadonlySet<string>;
  settledReplies: ReadonlySet<string>;
}

export function silentTurnFoldRowKeys(fold: SilentTurnFold): string[] {
  return fold.turns.flatMap(({ rowKeys }) => rowKeys);
}

export function resolveTranscriptAnchor(
  anchor: WindowAnchor,
  fold: SilentTurnFold | undefined,
  rowMessageIDs: (key: string) => readonly string[],
): TranscriptAnchor | null {
  if (fold) {
    for (const key of silentTurnFoldRowKeys(fold)) {
      const [messageID] = rowMessageIDs(key);
      if (messageID) return { ...anchor, key, messageID };
    }
    return null;
  }
  if (anchor.key.startsWith("silent-turns:")) return null;
  return { ...anchor, messageID: rowMessageIDs(anchor.key)[0] };
}

export function sumKnown(
  items: readonly (number | undefined)[],
): number | undefined {
  let total = 0;
  for (const value of items) {
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
}

interface CollapseInput {
  keys: readonly string[];
  replies: Readonly<Record<string, TranscriptReply>>;
  groups: Readonly<Record<string, ActivityGroup>>;
}

interface CollapseOverrides {
  revertKey?: string;
  /** Canonical row order with the staged revert inserted at its boundary. */
  revertKeys?: readonly string[];
  confirmationID?: string;
  progressID?: string;
  recovery?: (reply: TranscriptReply) => boolean;
}

const inputs = new WeakMap<TurnPathCollapseState, CollapseInput>();
const replyFacts = new WeakMap<
  TranscriptReply["segments"],
  ReplyCollapseFacts
>();

function collapseFacts(reply: TranscriptReply): ReplyCollapseFacts {
  let facts = replyFacts.get(reply.segments);
  if (!facts) {
    facts = summarizeReplyCollapseFacts(reply.segments);
    replyFacts.set(reply.segments, facts);
  }
  return facts;
}

function footerFor(group: ActivityGroup | undefined): string | undefined {
  return group?.silent ? group.completionOf : undefined;
}

function protectedReply(
  reply: TranscriptReply | undefined,
  overrides: CollapseOverrides,
) {
  return !!reply && (overrides.recovery?.(reply) ||
    (!!(overrides.confirmationID || overrides.progressID) &&
      reply.messageIDs.some((id) =>
        id === overrides.confirmationID || id === overrides.progressID
      )));
}

function protectedRow(
  input: CollapseInput,
  key: string,
  overrides: CollapseOverrides,
) {
  if (key === overrides.revertKey) return true;
  const group = input.groups[key];
  return group
    ? group.members.some((id) => protectedReply(input.replies[id], overrides))
    : protectedReply(input.replies[key], overrides);
}

/** Replace display keys only. Native replies keep their canonical identities. */
export function projectTurnPathCollapse(
  input: CollapseInput,
  overrides?: CollapseOverrides,
): TurnPathCollapseState {
  const keys: string[] = [];
  const folds = new Map<string, SilentTurnFold>();
  const members = new Map<string, FoldMember>();
  const compactedIntervals = new Set<string>();
  const settledReplies = new Set<string>();
  const { replies } = input;
  let turns: SilentTurn[] = [];
  let runStops: StopFact[] = [];
  let intervals: string[] = [];
  let intervalStops: StopFact[] = [];

  function flush() {
    if (!turns.length && !intervals.length) return;
    if (turns.length >= 2) {
      const fold: SilentTurnFold = {
        key: `silent-turns:${turns[0].key}`,
        turns,
        actions: turns.reduce((sum, turn) => sum + turn.actions, 0),
        errors: turns.reduce((sum, turn) => sum + turn.errors, 0),
        durationMs: sumKnown(turns.map((turn) => turn.durationMs)),
        cost: sumKnown(turns.map((turn) => turn.cost)),
        badges: aggregateTurnPathBadges(runStops),
      };
      keys.push(fold.key);
      folds.set(fold.key, fold);
      for (const turn of turns) {
        for (const key of turn.rowKeys) {
          members.set(key, { fold, turn });
          compactedIntervals.delete(key);
        }
      }
    } else if (turns.length) keys.push(...turns[0].rowKeys);
    keys.push(...intervals);
    turns = [];
    runStops = [];
    intervals = [];
    intervalStops = [];
  }

  for (const key of overrides?.revertKeys ?? input.keys) {
    const group = input.groups[key];
    if (footerFor(group)) continue;
    const protectedKey = overrides && protectedRow(input, key, overrides);
    if (group?.interval && !protectedKey) {
      const stops = projectIntervalStops(group, replies);
      if (isFoldableIntervalRow(group, replies, stops)) {
        intervals.push(key);
        intervalStops.push(...stops);
        if (stops.filter((stop) => !stop.completion).length >= 2) {
          compactedIntervals.add(key);
        }
        continue;
      }
    }
    const reply = replies[key];
    if (reply?.message.role === "assistant" && !protectedKey) {
      const facts = collapseFacts(reply);
      if (isReplyTurnSettled(reply, facts.live)) settledReplies.add(key);
      if (isCollapsibleSilentTurn(reply, facts)) {
        const stops = [...intervalStops, ...facts.stops];
        turns.push({
          key,
          rowKeys: [...intervals, key],
          startedAt: reply.segments.find((segment) =>
            segment.time
          )?.time?.created ??
            reply.message.time.created,
          actions: facts.actions,
          errors: facts.errors,
          badges: aggregateTurnPathBadges(stops),
          ...silentTurnOwnUsage(reply),
        });
        runStops.push(...stops);
        intervals = [];
        intervalStops = [];
        continue;
      }
    }
    flush();
    keys.push(key);
  }
  flush();
  const output = { keys, folds, members, compactedIntervals, settledReplies };
  inputs.set(output, input);
  return output;
}

function revertSplitsFold(
  base: TurnPathCollapseState,
  input: CollapseInput,
  key: string,
  keys: readonly string[],
): boolean {
  const at = keys.indexOf(key);
  if (at < 0) return false;
  let before = at - 1;
  let after = at + 1;
  while (before >= 0 && footerFor(input.groups[keys[before]])) before--;
  while (after < keys.length && footerFor(input.groups[keys[after]])) after++;
  const first = base.members.get(keys[before]);
  return !!first && first.fold === base.members.get(keys[after])?.fold;
}

/** Presentation exceptions are uncommon. Normally the state object is reused. */
export function overlayTurnPathCollapse(
  base: TurnPathCollapseState,
  overrides: CollapseOverrides,
): TurnPathCollapseState {
  const { revertKey, revertKeys, confirmationID, progressID, recovery } =
    overrides;
  if (!revertKey && !confirmationID && !progressID && !recovery) return base;
  const input = inputs.get(base);
  if (!input) return base;
  if (
    revertKey && revertKeys &&
    revertSplitsFold(base, input, revertKey, revertKeys)
  ) {
    return projectTurnPathCollapse(input, overrides);
  }
  for (const key of base.members.keys()) {
    if (protectedRow(input, key, overrides)) {
      return projectTurnPathCollapse(input, overrides);
    }
  }
  for (const key of base.compactedIntervals) {
    if (protectedRow(input, key, overrides)) {
      return projectTurnPathCollapse(input, overrides);
    }
  }
  for (const key of base.settledReplies) {
    if (
      protectedRow(input, key, overrides) &&
      collapseFacts(input.replies[key]).actions >= 2
    ) {
      return projectTurnPathCollapse(input, overrides);
    }
  }
  return base;
}

/** Apply canonical fold identities to the rows the transcript will render. */
export function visibleTurnPathKeys(
  collapse: TurnPathCollapseState,
  renderable: readonly string[],
): readonly string[] {
  if (!collapse.folds.size) return renderable;
  const emitted = new Set<string>();
  const keys: string[] = [];
  for (const key of renderable) {
    const fold = collapse.members.get(key)?.fold.key;
    if (!fold) keys.push(key);
    else if (!emitted.has(fold)) {
      emitted.add(fold);
      keys.push(fold);
    }
  }
  return keys;
}

export function silentTurnFoldLabel(turns: number): string {
  return countLabel(turns, "silent turn");
}

export function stepFoldLabel(steps: number): string {
  return countLabel(steps, "step");
}
