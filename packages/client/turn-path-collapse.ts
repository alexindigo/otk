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
type StopFact = Pick<TurnPathStop, "kind" | "skills" | "completion">;

export interface TurnPathBadge {
  kind: BadgeKind;
  count: number;
  label: string;
}

export function turnPathStopCount(
  stop: Pick<TurnPathStop, "kind" | "skills">,
): number {
  return stop.skills?.length ?? 1;
}

export function aggregateTurnPathBadges(
  stops: Iterable<StopFact>,
): TurnPathBadge[] {
  const counts = new Map<TurnPathKind, number>();
  for (const stop of stops) {
    if (stop.completion) continue;
    counts.set(
      stop.kind,
      (counts.get(stop.kind) ?? 0) + turnPathStopCount(stop),
    );
  }
  return badgeKinds.flatMap(([kind, noun]) => {
    const count = counts.get(kind);
    return count ? [{ kind, count, label: countLabel(count, noun) }] : [];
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
