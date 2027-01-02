// SPDX-License-Identifier: LGPL-3.0-only
import {
  activityWorkKind,
  isAssistantTerminal,
  type Part,
  type ToolCall,
} from "@otk/protocol";
import type { ActivityGroup } from "./activity-spans.ts";
import { sessionBoundary } from "./boundaries.ts";
import { countLabel } from "./count.ts";
import { externalToolTarget } from "./external-tool.ts";
import { elapsed, metaList, segmentDuration } from "./format.ts";
import { UNKNOWN_TIME } from "./message-presentation.ts";
import {
  isRunAttemptRecord,
  passiveRecord,
  workLogBookkeeping,
} from "./record-folds.ts";
import { toolFailure } from "./tool-failure.ts";
import type { TranscriptAnchor } from "./transcript-interaction.ts";
import type { TranscriptReply } from "./transcript-projection.ts";
import {
  isOutgoingActivityGroup,
  isToolTurnPathKind,
  permissionStopKind,
  permissionStopTargets,
  projectIntervalStops,
  selectExecutionStoppingFailures,
  toolCallTurnPathKind,
  type TurnPathKind,
  turnPathRunStop,
  type TurnPathStop,
} from "./turn-path.ts";
import type { WindowAnchor } from "./window.ts";

const badgeKinds = [
  ["skill", "skill load"],
  ["tool-shell", "shell command"],
  ["tool-edit", "file edit"],
  ["tool-read", "file read"],
  ["tool-search", "search"],
  ["tool-fetch", "web fetch"],
  ["tool-delegate", "subagent"],
  ["tool-todo", "task update"],
  ["tool-question", "question"],
  ["tool", "tool call"],
  ["permission-allowed", "allowed permission"],
  ["permission-rejected", "rejected permission"],
  ["permission-pending", "pending permission"],
  ["error", "error"],
  ["finish", "milestone"],
  ["event", "event"],
] as const;
type BadgeKind = typeof badgeKinds[number][0];
const BADGE_DETAIL_LIMIT = 90;
const BADGE_TOOLTIP_MAX_ITEMS = 8;
type StopFact =
  & Pick<
    TurnPathStop,
    | "kind"
    | "occurrenceCount"
    | "skill"
    | "skills"
    | "records"
    | "toolDetails"
    | "completion"
  >
  & Partial<Pick<TurnPathStop, "label" | "detail" | "preview">>;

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
  details: readonly string[];
  tooltip: string;
}

function cleanBadgeDetail(
  value: string | undefined,
  limit = BADGE_DETAIL_LIMIT,
): string | undefined {
  if (!value) return undefined;
  const line = value.trim().replace(/\s+/g, " ");
  if (!line) return undefined;
  return line.length > limit
    ? `${line.slice(0, limit - 3).toWellFormed()}...`
    : line;
}

function firstDetailLine(value: string | undefined): string | undefined {
  if (!value) return undefined;
  for (const raw of value.split(/\r?\n/)) {
    const clean = cleanBadgeDetail(raw);
    if (clean) return clean;
  }
  return undefined;
}

function stripTrailingCount(label: string): string {
  return label.replace(/\s+\(\d+\)$/, "").trim();
}

function dedupeBadgeDetails(items: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const clean = cleanBadgeDetail(item);
    if (!clean) continue;
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  return [...counts.entries()].map(([item, count]) =>
    count > 1 ? `${item} (${count})` : item
  );
}

/** Extract concise, human-readable item descriptions for a collapsed stop's badge tooltip. */
export function collectTurnPathBadgeDetails(stop: StopFact): string[] {
  if (stop.completion) return [];
  if (stop.kind === "skill") {
    const names = stop.skills?.length
      ? stop.skills.map((skill) => cleanBadgeDetail(skill.name))
      : stop.skill?.name
      ? [cleanBadgeDetail(stop.skill.name)]
      : [cleanBadgeDetail(stop.label)];
    return names.filter((name): name is string => !!name);
  }
  if (isToolTurnPathKind(stop.kind)) {
    if (stop.toolDetails && stop.toolDetails.length > 1) {
      const items = stop.toolDetails
        .map((detail) =>
          cleanBadgeDetail(detail.heading) ??
            firstDetailLine(detail.input?.text)
        )
        .filter((item): item is string => !!item);
      if (items.length) return items;
    }
    const label = cleanBadgeDetail(stop.label);
    if (label) return [label];
    const single = stop.toolDetails?.[0];
    const fromDetail = cleanBadgeDetail(single?.heading) ??
      firstDetailLine(single?.input?.text);
    if (fromDetail) return [fromDetail];
    const preview = cleanBadgeDetail(stop.preview);
    return preview ? [preview] : [];
  }
  if (
    stop.kind === "permission-allowed" ||
    stop.kind === "permission-rejected" ||
    stop.kind === "permission-pending"
  ) {
    if (stop.records?.length) {
      const items: string[] = [];
      for (const record of stop.records) {
        if (record.part.kind !== "external" || !record.part.activity) continue;
        const activity = record.part.activity;
        const targets = permissionStopTargets(activity, record.part.source);
        const action = activity.detail?.trim() || activity.title.trim() ||
          "Permission";
        const line = targets.length
          ? `${action}: ${targets.join(", ")}`
          : metaList([activity.title.trim() || "Permission", activity.detail]);
        const clean = cleanBadgeDetail(line);
        if (clean) items.push(clean);
      }
      if (items.length) return items;
    }
    const baseLabel = cleanBadgeDetail(stop.label);
    const detail = cleanBadgeDetail(stop.detail);
    if (baseLabel && detail && !baseLabel.includes(detail)) {
      const combined = cleanBadgeDetail(
        `${stripTrailingCount(baseLabel)} - ${detail}`,
      );
      return combined ? [combined] : [baseLabel];
    }
    if (baseLabel) return [baseLabel];
    return detail ? [detail] : [];
  }
  if (stop.kind === "error") {
    const label = stop.label?.trim();
    const detail = stop.detail?.trim();
    const reason = label && detail && !detail.startsWith(label)
      ? `${label} - ${detail}`
      : detail || label;
    const primary = cleanBadgeDetail(reason) ??
      cleanBadgeDetail(stop.preview);
    return primary ? [primary] : [];
  }
  if (stop.kind === "finish") {
    const primary = cleanBadgeDetail(stop.preview) ??
      cleanBadgeDetail(stop.label) ??
      cleanBadgeDetail(stop.detail);
    return primary ? [primary] : [];
  }
  if (stop.kind === "event") {
    if (stop.records && stop.records.length > 1) {
      const items: string[] = [];
      for (const record of stop.records) {
        if (record.part.kind !== "external") continue;
        const activity = record.part.activity;
        const title = activity?.title.trim() || activity?.kindLabel.trim() ||
          record.part.name;
        const line = firstDetailLine(activity?.detail);
        const entry = cleanBadgeDetail(
          metaList([title, line && line !== title ? line : undefined]),
        );
        if (entry) items.push(entry);
      }
      if (items.length) return items;
    }
    const primary = cleanBadgeDetail(stop.label) ??
      firstDetailLine(stop.detail) ??
      cleanBadgeDetail(stop.preview);
    return primary ? [primary] : [];
  }
  return [];
}

/** Format a summary badge's multiline hover tooltip with bounded, deduplicated details. */
export function formatTurnPathBadgeTooltip(
  label: string,
  details: readonly string[],
  maxItems = BADGE_TOOLTIP_MAX_ITEMS,
): string {
  const unique = dedupeBadgeDetails(details);
  if (!unique.length) return label;
  const limit = Math.max(1, Math.floor(maxItems));
  const visible = unique.slice(0, limit);
  const lines = [label, ...visible.map((item) => `- ${item}`)];
  if (unique.length > limit) {
    lines.push(`+${unique.length - limit} more`);
  }
  return lines.join("\n");
}

/** Fold hover labels describe elapsed work, not its start time of day. */
export function formatFoldHoverDuration(
  durationMs: number | undefined,
): string | undefined {
  return durationMs !== undefined && Number.isFinite(durationMs) &&
      durationMs >= 0
    ? elapsed(durationMs).text
    : undefined;
}

/** Format combined elapsed duration hover tooltip for fold pin and footsteps count. */
export function formatFoldDurationTooltip(
  title: string,
  durationMs: number | undefined,
): string {
  return `${title} - ${formatFoldHoverDuration(durationMs) ?? UNKNOWN_TIME}`;
}

/** Overall wall-clock span, including gaps and untimed intermediate stops.
 * Without timestamps, retain whatever measured durations are available. */
export function summarizeTurnStepTiming(
  stops: readonly (
    & Pick<TurnPathStop, "startedAt" | "durationMs" | "completion" | "records">
    & Partial<Pick<TurnPathStop, "kind">>
  )[],
): { startedAt?: number; durationMs?: number } {
  let minStart = Infinity;
  let maxEnd = -Infinity;
  let knownDurationSum = 0;
  let hasKnownDuration = false;
  for (const stop of stops) {
    if (stop.completion) continue;
    const duration = stop.durationMs;
    const knownDuration = duration !== undefined && Number.isFinite(duration) &&
      duration >= 0;
    if (knownDuration) {
      knownDurationSum += duration;
      hasKnownDuration = true;
    }
    if (
      stop.startedAt !== undefined && Number.isFinite(stop.startedAt) &&
      stop.startedAt > 0
    ) {
      minStart = Math.min(minStart, stop.startedAt);
      maxEnd = Math.max(
        maxEnd,
        stop.startedAt + (knownDuration ? duration : 0),
      );
    }
    for (const record of stop.records ?? []) {
      if (!Number.isFinite(record.time) || record.time <= 0) continue;
      minStart = Math.min(minStart, record.time);
      maxEnd = Math.max(maxEnd, record.time);
    }
  }
  const startedAt = Number.isFinite(minStart) ? minStart : undefined;
  const spanMs = startedAt !== undefined && Number.isFinite(maxEnd) &&
      maxEnd >= startedAt
    ? maxEnd - startedAt
    : undefined;
  const durationMs = spanMs !== undefined
    ? spanMs > 0 || hasKnownDuration ? spanMs : undefined
    : hasKnownDuration
    ? knownDurationSum
    : undefined;
  return { startedAt, durationMs };
}

/** Sum combined duration across collapsed step stops without letting instantaneous
 * point-in-time context records (permissions/events) hide timed tool durations. */
export function sumTurnStepDuration(
  stops: readonly Pick<TurnPathStop, "kind" | "durationMs" | "completion">[],
): number | undefined {
  let total = 0;
  let hasKnown = false;
  for (const stop of stops) {
    if (stop.completion) continue;
    const duration = stop.durationMs;
    if (duration !== undefined && Number.isFinite(duration) && duration >= 0) {
      total += duration;
      hasKnown = true;
    } else if (
      isToolTurnPathKind(stop.kind) || stop.kind === "skill" ||
      stop.kind === "error"
    ) {
      return undefined;
    }
  }
  return hasKnown ? total : undefined;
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
 * remain visible outside work folds, even after the turn settles. */
export function isStopFoldBreakout(
  stop: Pick<TurnPathStop, "kind" | "executionState" | "skill" | "skills">,
): boolean {
  if (isLiveActiveStop(stop) || stop.executionState === "failed") {
    return true;
  }
  if (
    stop.kind === "error" && stop.executionState !== "completed" ||
    stop.kind === "permission-rejected"
  ) {
    return true;
  }
  return false;
}

function isLiveActiveStop(
  stop: Pick<TurnPathStop, "kind" | "executionState" | "skill" | "skills">,
): boolean {
  return stop.executionState === "live";
}

function countNonCompletionStops(stops: readonly StopFact[]): number {
  return stops.reduce(
    (count, stop) => count + (stop.completion ? 0 : turnPathStopCount(stop)),
    0,
  );
}

/** One context event is already a complete, readable spine row. */
export function isStandaloneSingleEvent(
  stretch: readonly StopFact[],
): boolean {
  const active = stretch.filter((stop) => !stop.completion);
  return active.length === 1 && turnPathStopCount(active[0]) === 1 &&
    (active[0].kind === "finish" || active[0].kind === "event");
}

/** Completed work folds even a single tool, but never wraps one context event. */
export function shouldFoldCompletedStretch(
  stretch: readonly StopFact[],
): boolean {
  return countNonCompletionStops(stretch) >= 1 &&
    !isStandaloneSingleEvent(stretch);
}

/** Partition a turn's stops into folded finished stretches and visible active /
 * breakout stops. A settled run without breakouts folds under `owner` if it has
 * any non-completion items. Otherwise, folds every finished stretch around
 * breakouts with stable disclosure keys
 * (`owner` for the leading stretch, `${owner}:after:${breakoutID}` after a
 * breakout) while keeping active/pending/error stops visible. */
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
  if (settled && !stops.some(isStopFoldBreakout)) {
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
  const segments: ProgressiveStepSegment<T>[] = [];
  const pushVisible = (items: readonly T[]) => {
    const previous = segments.at(-1);
    if (previous?.kind === "visible") previous.stops.push(...items);
    else segments.push({ kind: "visible", stops: [...items] });
  };
  for (let index = 0; index < stops.length;) {
    if (!isStopFoldBreakout(stops[index])) {
      const start = index;
      while (index < stops.length && !isStopFoldBreakout(stops[index])) {
        index++;
      }
      const stretch = stops.slice(start, index);
      if (shouldFoldCompletedStretch(stretch)) {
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

/** Gate the entire reply row (including its spine dot) purely by whether the
 * reply row owns visible content (prose body, streaming progress, recovery
 * notice, or an unfolded empty-prose placeholder with no question record).
 * Prevents blank reply dots on zero-prose failed/interrupted replies, folded
 * silent turns, question-only slices, and non-tail tool/thinking-only slices. */
export function shouldShowReplyRow(input: {
  hasTurnPath: boolean;
  hasMessageBody: boolean;
  hasEndContent: boolean;
  progress: boolean;
  hasRecovery: boolean;
  showEmptyProsePlaceholder: boolean;
  hasFoldedSteps: boolean;
  hasAnySteps?: boolean;
}): boolean {
  if (!input.hasTurnPath) return true;
  return input.hasMessageBody || input.progress || input.hasRecovery ||
    (input.showEmptyProsePlaceholder && !input.hasFoldedSteps &&
      !input.hasEndContent);
}

function summarizeToolCallLabel(call: ToolCall): string {
  switch (call.tool) {
    case "skill":
      return call.name.trim() || "skill";
    case "read":
      return call.path ? `Read ${call.path}` : "Read";
    case "edit":
      return call.path ? `Edit ${call.path}` : "Edit";
    case "write":
      return call.path ? `Write ${call.path}` : "Write";
    case "bash": {
      const target = cleanBadgeDetail(call.description || call.command);
      return target ? `Run ${target}` : "Run shell";
    }
    case "search": {
      const target = [call.pattern?.trim(), call.path?.trim()]
        .filter(Boolean)
        .join(" in ");
      return target ? `Search ${target}` : "Search";
    }
    case "fetch":
      return call.url ? `Fetch ${call.url}` : "Fetch";
    case "websearch":
      return call.query ? `Web search ${call.query}` : "Web search";
    case "patch": {
      const paths = call.files
        .map((file) => file.path ?? file.oldPath)
        .filter(Boolean)
        .join(", ");
      return paths ? `Patch ${paths}` : "Patch";
    }
    case "todo":
      return countLabel(call.items.length, "task");
    case "question":
      return "Question";
    case "task":
      return call.description?.trim() || "Task";
    case "external": {
      const target = externalToolTarget(call);
      return target ? `${call.name} ${target}` : call.name;
    }
    default: {
      const fallback = call as { title?: string; tool?: string };
      return cleanBadgeDetail(fallback.title) ?? fallback.tool ?? "Tool";
    }
  }
}

export function aggregateTurnPathBadges(
  stops: Iterable<StopFact>,
): TurnPathBadge[] {
  const counts = new Map<TurnPathKind, number>();
  const rawDetails = new Map<TurnPathKind, string[]>();
  for (const stop of stops) {
    if (stop.completion) continue;
    counts.set(
      stop.kind,
      (counts.get(stop.kind) ?? 0) + turnPathStopCount(stop),
    );
    const items = collectTurnPathBadgeDetails(stop);
    if (items.length) {
      const bucket = rawDetails.get(stop.kind) ?? [];
      bucket.push(...items);
      rawDetails.set(stop.kind, bucket);
    }
  }
  return badgeKinds.flatMap(([kind, noun]) => {
    const count = counts.get(kind);
    if (!count) return [];
    const label = countLabel(
      count,
      noun,
      kind === "tool-search" ? "searches" : `${noun}s`,
    );
    const details = dedupeBadgeDetails(rawDetails.get(kind) ?? []);
    return [{
      kind,
      count,
      label,
      details,
      tooltip: formatTurnPathBadgeTooltip(label, details),
    }];
  });
}

interface ReplyCollapseFacts {
  actions: number;
  errors: number;
  live: boolean;
  hasProse: boolean;
  hasQuestion: boolean;
  stops: TurnPathStop[];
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
  for (const { messageID, parts, time } of segments) {
    for (const part of parts) {
      if (workLogBookkeeping(part) || isRunAttemptRecord(part)) continue;
      if (part.kind === "text") facts.hasProse = true;
      if (part.kind === "tool") {
        if (part.call.tool === "question") facts.hasQuestion = true;
        const failure = toolFailure(part.call);
        const failed = !!failure;
        facts.actions++;
        if (failed) facts.errors++;
        const label = summarizeToolCallLabel(part.call);
        const stop = turnPathRunStop(
          messageID,
          {
            key: part.id,
            lane: "action",
            label,
            partIDs: [part.id],
            failed,
          },
          new Map([[part.id, part]]),
          new Map([[part.id, messageID]]),
        );
        facts.stops.push({
          ...stop,
          kind: failed ? "error" : toolCallTurnPathKind(part.call),
          label,
          executionState: failed ? "completed" : stop.executionState,
          ...(failed ? { detail: `${label} - ${failure}` } : {}),
        });
      } else if (part.kind === "external") {
        const activity = part.activity;
        const failed = !!part.failure || activity?.tone === "error";
        if (!failed && (!activity || passiveRecord(activity))) continue;
        facts.actions++;
        if (failed) facts.errors++;
        const summaryKind = activity?.summary?.kind;
        const kind: TurnPathKind = failed
          ? "error"
          : activityWorkKind(activity) === "shell"
          ? "tool-shell"
          : summaryKind === "permission" && activity
          ? permissionStopKind(activity)
          : summaryKind === "skill"
          ? "skill"
          : summaryKind === "subagent" || summaryKind === "shell"
          ? "finish"
          : "event";
        const skillName = kind === "skill" && activity
          ? activity.parameters?.find(({ key }) => key === "name")?.value
            .trim() ||
            activity.title.replace(/^Skill\s+/i, "").trim() || "skill"
          : undefined;
        const title = activity?.entity?.label
          ? `${activity.entity.label} ${activity.title}`
          : activity?.title.trim() || activity?.kindLabel.trim() || part.name;
        const detail = part.failure?.facts?.reason?.trim() ||
          activity?.detail?.trim();
        facts.stops.push({
          id: `${messageID}:${part.id}`,
          kind,
          label: skillName ??
            metaList([title, detail && detail !== title ? detail : undefined]),
          preview: title,
          executionState: "completed",
          startedAt: time?.created,
          ...(detail ? { detail } : {}),
          records: [{
            messageID,
            time: time?.created ?? 0,
            part,
          }],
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
  authoritativeState?: "running" | "settled" | "unknown",
): boolean {
  if (authoritativeState === "settled" || authoritativeState === "running") {
    return !live && !reply.pending;
  }
  return isAssistantTerminal(reply.message) && !reply.pending && !live &&
    !isLiveRun(reply.runStatus);
}

export function isCollapsibleSilentTurn(
  reply: TranscriptReply,
  facts: ReplyCollapseFacts = summarizeReplyCollapseFacts(reply.segments),
  options?: {
    recoveredByFollowUp?: boolean;
    live?: boolean;
    authoritativeState?: "running" | "settled" | "unknown";
  },
): boolean {
  return isReplyTurnSettled(
    reply,
    options?.live ?? facts.live,
    options?.authoritativeState,
  ) && !isFailedRun(reply) &&
    facts.actions > 0 && !facts.hasProse && !facts.hasQuestion &&
    (options?.recoveredByFollowUp === true ||
      !hasExecutionStoppingReplyRecord(reply));
}

/** Borrow the same terminal-failure contract as Message's visible error footer.
 * A singleton silent fold must not hide a retained execution failure. */
function hasExecutionStoppingReplyRecord(reply: TranscriptReply): boolean {
  const failures = reply.segments.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.kind === "external" && part.failure
        ? [{
          key: part.id,
          lane: "action" as const,
          label: part.activity?.title ?? part.name,
          partIDs: [part.id],
          failed: true,
          failure: part.failure,
        }]
        : []
    )
  );
  return selectExecutionStoppingFailures(failures, reply).length > 0;
}

export function shouldCompactTurnSteps(
  settled: boolean,
  stops: readonly StopFact[],
): boolean {
  return settled && shouldFoldCompletedStretch(stops);
}

/** Context records are delivered snapshots, not streaming calls. A continuing
 * assistant can settle interim/unknown reports, but never a queued item or an
 * unanswered decision. Callers still enforce context role and reply lifecycle. */
export function isHistoricalContextStateSettled(
  part: Part,
  recoveredByFollowUp: boolean,
): boolean {
  if (part.kind === "tool") {
    return part.call.status === "completed" || part.call.status === "error";
  }
  if (part.kind !== "external") return true;
  const activity = part.activity;
  if (activity?.direction === "outgoing") return false;
  const state = activity?.state;
  const category: string | undefined = activity?.category;
  if (
    category === "decision" && state?.facts.terminal !== true ||
    activity?.summary?.kind === "permission" &&
      permissionStopKind(activity) === "permission-pending" ||
    activity?.summary?.kind === "question" && state?.facts.terminal !== true
  ) return false;
  if (!state) return true;
  if (!state.facts.active && state.facts.terminal === true) return true;
  if (state.facts.active === false && state.facts.terminal === false) {
    return false;
  }
  return recoveredByFollowUp &&
    (state.facts.active === true || state.facts.terminal === null);
}

function settleHistoricalContextStop(
  stop: TurnPathStop,
  recoveredByFollowUp: boolean,
): TurnPathStop {
  return recoveredByFollowUp && stop.executionState === "live" &&
      (stop.kind === "event" || stop.kind === "finish" ||
        stop.kind === "tool-shell" || stop.kind === "error") &&
      !!stop.records?.length &&
      stop.records.every(({ part }) =>
        isHistoricalContextStateSettled(part, recoveredByFollowUp)
      )
    ? { ...stop, executionState: "completed" }
    : stop;
}

export function isFoldableIntervalRow(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
  stops?: readonly TurnPathStop[],
  options?: {
    recoveredByFollowUp?: boolean;
    authoritativeState?: "running" | "settled" | "unknown";
  },
): boolean {
  const authoritativeState = options?.authoritativeState;
  const allowLive = authoritativeState
    ? authoritativeState === "running"
    : true;
  const resolvedStops = stops ??
    projectIntervalStops(group, replies, undefined, allowLive);
  return !!group.interval && !group.silent &&
    !isOutgoingActivityGroup(group, replies) && resolvedStops.length > 0 &&
    resolvedStops.every((stop) =>
      !isStopFoldBreakout(
        settleHistoricalContextStop(
          stop,
          options?.recoveredByFollowUp === true,
        ),
      ) ||
      options?.recoveredByFollowUp === true && stop.kind === "error" &&
        stop.executionState !== "live"
    ) &&
    group.members.every((key) => {
      const reply = replies[key];
      return reply && !reply.pending &&
        (authoritativeState === "settled" || !isLiveRun(reply.runStatus)) &&
        reply.message.role === "context" && !sessionBoundary(reply.message) &&
        !reply.segments.some(({ parts }) =>
          parts.some((part) =>
            !isHistoricalContextStateSettled(
              part,
              options?.recoveredByFollowUp === true ||
                authoritativeState === "settled",
            )
          )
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
  startedAt?: number;
  turns: readonly SilentTurn[];
  actions: number;
  errors: number;
  badges: readonly TurnPathBadge[];
  /** Full chronological work, including trailing intervals. */
  stops: readonly TurnPathStop[];
  rowKeys: readonly string[];
}

export interface LeadingTurnWork {
  rowKeys: readonly string[];
  stops: readonly TurnPathStop[];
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
  leadingWork: ReadonlyMap<string, LeadingTurnWork>;
  leadingOwners: ReadonlyMap<string, string>;
}

export function silentTurnFoldRowKeys(fold: SilentTurnFold): string[] {
  return [...fold.rowKeys];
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
  authoritativeActivity?: {
    readonly state: "running" | "settled" | "unknown";
    readonly liveReplyKey?: string;
  };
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

/** Recovery requires the next conversation row in this session, not merely
 * some later reply beyond a user action, boundary or protected record. */
export function hasContinuingAssistantAfter(
  keys: readonly string[],
  startIndex: number,
  input: CollapseInput,
  overrides?: CollapseOverrides,
): boolean {
  const first = input.groups[keys[startIndex]];
  const sessionID = input.replies[first?.members[0] ?? keys[startIndex]]
    ?.message.sessionID;
  for (let index = startIndex + 1; index < keys.length; index++) {
    const key = keys[index];
    if (overrides && protectedRow(input, key, overrides)) return false;
    const group = input.groups[key];
    if (group?.interval) {
      if (footerFor(group)) continue;
      if (
        !isFoldableIntervalRow(group, input.replies, undefined, {
          recoveredByFollowUp: true,
          authoritativeState: overrides?.authoritativeActivity?.state,
        }) ||
        group.members.some((id) =>
          input.replies[id]?.message.sessionID !== sessionID
        )
      ) return false;
      continue;
    }
    const reply = input.replies[key];
    return reply?.message.role === "assistant" && !isFailedRun(reply) &&
      reply.message.sessionID === sessionID;
  }
  return false;
}

/** One destination for virtual scrolling, Work log and retained-source reveal. */
export function turnPathRevealOwner(
  collapse: TurnPathCollapseState,
  rowKey: string,
): string {
  return collapse.leadingOwners.get(rowKey) ??
    collapse.members.get(rowKey)?.fold.key ?? rowKey;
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
  const leadingWork = new Map<string, LeadingTurnWork>();
  const leadingOwners = new Map<string, string>();
  const { replies } = input;
  let turns: SilentTurn[] = [];
  let intervals: string[] = [];
  let intervalStops: TurnPathStop[] = [];
  let rows: { key: string; stops: readonly TurnPathStop[] }[] = [];

  function takeLeadingWork(): LeadingTurnWork {
    const work = {
      rowKeys: rows.map(({ key }) => key),
      stops: rows.flatMap(({ stops }) => stops),
    };
    turns = [];
    intervals = [];
    intervalStops = [];
    rows = [];
    return work;
  }

  function flush() {
    if (!turns.length && !intervals.length) return;
    const savedTurns = turns;
    const work = takeLeadingWork();
    const stops = work.stops;
    if (
      (savedTurns.length >= 1 || work.rowKeys.length > 1) &&
      shouldFoldCompletedStretch(stops)
    ) {
      const firstKey = savedTurns[0]?.key ?? work.rowKeys[0];
      const fold: SilentTurnFold = {
        key: `silent-turns:${firstKey}`,
        startedAt:
          summarizeTurnStepTiming(savedTurns.length ? savedTurns : stops)
            .startedAt,
        turns: savedTurns,
        actions: countNonCompletionStops(stops),
        errors: stops.filter((stop) => stop.kind === "error").length,
        durationMs: savedTurns.length
          ? sumKnown(savedTurns.map((turn) => turn.durationMs))
          : summarizeTurnStepTiming(stops).durationMs,
        cost: savedTurns.length
          ? sumKnown(savedTurns.map((turn) => turn.cost))
          : undefined,
        badges: aggregateTurnPathBadges(stops),
        stops,
        rowKeys: work.rowKeys,
      };
      keys.push(fold.key);
      folds.set(fold.key, fold);
      for (const key of work.rowKeys) {
        const turn = savedTurns.find((turn) => turn.rowKeys.includes(key)) ??
          savedTurns.at(-1) ?? {
          key: firstKey,
          rowKeys: work.rowKeys,
          startedAt: fold.startedAt ?? 0,
          actions: fold.actions,
          errors: fold.errors,
          badges: fold.badges,
        };
        members.set(key, { fold, turn });
      }
    } else {
      keys.push(...work.rowKeys);
      if (shouldFoldCompletedStretch(stops)) {
        for (const key of work.rowKeys) compactedIntervals.add(key);
      }
    }
  }

  const sourceKeys = overrides?.revertKeys ?? input.keys;
  for (const [index, key] of sourceKeys.entries()) {
    const group = input.groups[key];
    if (footerFor(group)) continue;
    const protectedKey = overrides && protectedRow(input, key, overrides);
    if (group?.interval && !protectedKey) {
      const authoritativeState = overrides?.authoritativeActivity?.state;
      const stops = projectIntervalStops(
        group,
        replies,
        undefined,
        authoritativeState ? authoritativeState === "running" : true,
      );
      const recoveredByFollowUp = hasContinuingAssistantAfter(
        sourceKeys,
        index,
        input,
        overrides,
      );
      if (
        isFoldableIntervalRow(group, replies, stops, {
          recoveredByFollowUp,
          authoritativeState,
        })
      ) {
        const settledStops = recoveredByFollowUp
          ? stops.map((stop) =>
            stop.kind === "error"
              ? { ...stop, executionState: "completed" as const }
              : settleHistoricalContextStop(stop, recoveredByFollowUp)
          )
          : stops;
        intervals.push(key);
        intervalStops.push(...settledStops);
        rows.push({ key, stops: settledStops });
        continue;
      }
    }
    const reply = replies[key];
    if (reply?.message.role === "assistant" && !protectedKey) {
      const facts = collapseFacts(reply);
      const authoritative = overrides?.authoritativeActivity;
      const live = authoritative
        ? authoritative.state === "running" &&
          authoritative.liveReplyKey === key
        : facts.live;
      if (isReplyTurnSettled(reply, live, authoritative?.state)) {
        settledReplies.add(key);
      }
      if (
        isCollapsibleSilentTurn(reply, facts, {
          live,
          authoritativeState: authoritative?.state,
          recoveredByFollowUp: facts.errors > 0 &&
            hasContinuingAssistantAfter(sourceKeys, index, input, overrides),
        })
      ) {
        // Whole-row folds cannot expose a stop nested inside their closed body.
        // Keep breakout rows on the spine so Message partitions their own steps.
        if (facts.stops.some(isStopFoldBreakout)) {
          flush();
          keys.push(key);
          continue;
        }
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
        rows.push({ key, stops: facts.stops });
        intervals = [];
        intervalStops = [];
        continue;
      }
      if (rows.length) {
        const work = takeLeadingWork();
        leadingWork.set(key, work);
        for (const rowKey of work.rowKeys) leadingOwners.set(rowKey, key);
      }
    }
    flush();
    keys.push(key);
  }
  flush();
  const output = {
    keys,
    folds,
    members,
    compactedIntervals,
    settledReplies,
    leadingWork,
    leadingOwners,
  };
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
  const input = inputs.get(base);
  if (input && overrides.authoritativeActivity) {
    return projectTurnPathCollapse(input, overrides);
  }
  if (!revertKey && !confirmationID && !progressID && !recovery) return base;
  if (!input) return base;
  if (
    revertKey && revertKeys &&
    (base.leadingWork.size > 0 ||
      revertSplitsFold(base, input, revertKey, revertKeys))
  ) {
    return projectTurnPathCollapse(input, overrides);
  }
  for (const [key, owner] of base.leadingOwners) {
    if (
      protectedRow(input, key, overrides) ||
      protectedRow(input, owner, overrides)
    ) {
      return projectTurnPathCollapse(input, overrides);
    }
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
      shouldFoldCompletedStretch(collapseFacts(input.replies[key]).stops)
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
  if (!collapse.folds.size && !collapse.leadingOwners.size) return renderable;
  const emitted = new Set<string>();
  const keys: string[] = [];
  for (const key of renderable) {
    if (collapse.leadingOwners.has(key)) continue;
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
