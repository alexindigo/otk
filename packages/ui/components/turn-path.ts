// SPDX-License-Identifier: LGPL-3.0-only
import type { Activity, Part } from "@otk/protocol";
import {
  type ActivityGroup,
  elapsed,
  metaList,
  type TranscriptReply,
  workLogBookkeeping,
} from "@otk/client";
import type { WorkRun } from "./work-log.ts";

export type TurnPathKind =
  | "reply"
  | "tool"
  | "permission-allowed"
  | "permission-rejected"
  | "permission-pending"
  | "error"
  | "finish"
  | "end";

export interface TurnPathStop {
  id: string;
  kind: TurnPathKind;
  /** Short human-readable label rendered on chips or accessible names. */
  label: string;
  /** Hover / focus preview text shown through OTK's shared TooltipHost. */
  preview: string;
  /** Optional single-line detail unfolded inline below a chip. */
  detail?: string;
  /** Underlying WorkRun key for action/delegation stops. */
  runKey?: string;
  /** Child session link for milestone stops when available. */
  childSessionID?: string;
  /** Real start timestamp (epoch ms) when known. */
  startedAt?: number;
  /** Real elapsed duration in ms when known. */
  durationMs?: number;
}

export interface ReplyTurnPath {
  before: TurnPathStop[];
  reply: TurnPathStop;
  after: TurnPathStop[];
  end?: TurnPathStop;
}

function capitalize(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function runDuration(run: Pick<WorkRun, "start" | "end">): number | undefined {
  return run.start !== undefined && run.end !== undefined
    ? Math.max(0, run.end - run.start)
    : undefined;
}

function timingFields(
  startedAt?: number,
  durationMs?: number,
): Pick<TurnPathStop, "startedAt" | "durationMs"> {
  return {
    ...(startedAt !== undefined && Number.isFinite(startedAt)
      ? { startedAt }
      : {}),
    ...(durationMs !== undefined && Number.isFinite(durationMs) &&
        durationMs >= 0
      ? { durationMs }
      : {}),
  };
}

/** Format plain left-of-dot hover timing readout (`<start time> · <duration>`)
 * using OTK's shared Clock formatter, elapsed duration owner, and metaList. */
export function formatTurnPathTiming(
  startedAt: number | undefined,
  durationMs: number | undefined,
  formatClock?: (at: number) => string,
): string | undefined {
  const start = startedAt !== undefined && Number.isFinite(startedAt) &&
      formatClock
    ? formatClock(startedAt)
    : undefined;
  const duration = durationMs !== undefined && Number.isFinite(durationMs) &&
      durationMs >= 0
    ? elapsed(durationMs).text
    : undefined;
  const text = metaList([start, duration]);
  return text || undefined;
}

function partOrdinals(
  segments: readonly TranscriptReply["segments"][number][],
): { ordinals: Map<string, number>; firstProse: number } {
  const ordinals = new Map<string, number>();
  let index = 0;
  let firstProse = Infinity;
  for (const segment of segments) {
    for (const part of segment.parts) {
      ordinals.set(part.id, index);
      if (part.kind === "text" && firstProse === Infinity) {
        firstProse = index;
      }
      index++;
    }
  }
  return { ordinals, firstProse };
}

function runPosition(
  run: WorkRun,
  ordinals: ReadonlyMap<string, number>,
): number {
  let first = Infinity;
  for (const id of run.partIDs) {
    const pos = ordinals.get(id);
    if (pos !== undefined && pos < first) first = pos;
  }
  return first;
}

/** Convert non-thinking WorkRuns into concise Variant C tool/delegation stops. */
export function turnPathRunStop(
  ownerID: string,
  run: WorkRun,
): TurnPathStop {
  const agent = run.agent ? capitalize(run.agent) : undefined;
  const label = run.label.trim() || (agent ?? "Action");
  const detail = agent && !label.toLowerCase().startsWith(agent.toLowerCase())
    ? `${agent} - ${label}`
    : label;
  const countSuffix = run.partIDs.length > 1 ? ` (${run.partIDs.length})` : "";
  const chipLabel = `${label}${countSuffix}`;
  return {
    id: `${ownerID}:run:${run.key}`,
    kind: "tool",
    label: chipLabel,
    preview: `${detail}${countSuffix}`,
    detail: run.failureReason
      ? `${detail} - ${run.failureReason}`
      : `${detail}${countSuffix}`,
    runKey: run.key,
    childSessionID: run.child,
    ...timingFields(run.start, runDuration(run)),
  };
}

/** Convert a failed WorkRun into a red error stop aligned onto the spine. */
export function turnPathErrorStop(
  ownerID: string,
  run: WorkRun,
): TurnPathStop {
  const label = run.repeatedFailure?.caption ?? (run.label.trim() || "Action");
  const detail = run.failureReason ? `${label} - ${run.failureReason}` : label;
  return {
    id: `${ownerID}:error:${run.key}`,
    kind: "error",
    label,
    preview: detail,
    detail,
    runKey: run.key,
    childSessionID: run.child,
    ...timingFields(run.start, runDuration(run)),
  };
}

/** Project one assistant reply's chronological Variant C spine stops from its
 * segments and prepared WorkRuns (single source of truth). */
export function projectReplyTurnPath(input: {
  ownerID: string;
  segments: readonly TranscriptReply["segments"][number][];
  runs?: readonly WorkRun[];
  showWorkStrip?: boolean;
  workSummary?: string;
  workActionText?: string;
  replyPreview?: string;
  replyStartedAt?: number;
  replyDurationMs?: number;
}): ReplyTurnPath {
  const { ordinals, firstProse } = partOrdinals(input.segments);
  const before: TurnPathStop[] = [];
  const after: TurnPathStop[] = [];
  for (const run of input.runs ?? []) {
    if (run.lane === "thinking" || run.failed) continue;
    const stop = turnPathRunStop(input.ownerID, run);
    if (runPosition(run, ordinals) < firstProse) before.push(stop);
    else after.push(stop);
  }
  const snippet = input.replyPreview?.trim().split(/\r?\n/)[0]?.slice(0, 120);
  const replyTiming = timingFields(input.replyStartedAt, input.replyDurationMs);
  const reply: TurnPathStop = {
    id: `${input.ownerID}:reply`,
    kind: "reply",
    label: "Reply",
    preview: snippet ? `Reply - ${snippet}` : "Assistant reply",
    ...replyTiming,
  };
  const workDetail = input.workSummary?.trim() ||
    (input.workActionText
      ? `Work log - ${input.workActionText}`
      : "Open turn work log");
  const end: TurnPathStop | undefined = input.showWorkStrip
    ? {
      id: `${input.ownerID}:end`,
      kind: "end",
      label: "Work log",
      preview: `Turn path - ${workDetail}`,
      ...replyTiming,
    }
    : undefined;
  return { before, reply, after, end };
}

function singleActivity(
  reply: TranscriptReply | undefined,
): Activity | undefined {
  const part: Part | undefined = reply?.message.parts[0];
  return reply?.message.parts.length === 1 && part?.kind === "external"
    ? part.activity
    : undefined;
}

/** Classify a permission Activity record into green allowed or red rejected/pending. */
export function permissionStopKind(
  activity: Activity,
): "permission-allowed" | "permission-rejected" | "permission-pending" {
  const key = (activity.state?.key ?? "").toLowerCase();
  const title = activity.title.toLowerCase();
  const outcome = activity.parameters?.find((p) => p.key === "outcome")?.value
    ?.toLowerCase() ?? "";
  if (
    activity.tone === "error" ||
    /reject|den(?:y|ied)|cancel/.test(key) ||
    /reject|den(?:y|ied)|cancel/.test(title) ||
    /reject|den(?:y|ied)|cancel/.test(outcome)
  ) {
    return "permission-rejected";
  }
  if (
    activity.state?.facts && !activity.state.facts.terminal ||
    /pend|wait|queue|ask/.test(key)
  ) {
    return "permission-pending";
  }
  return "permission-allowed";
}

/** Project a pure single-record subagent or shell completion interval into a
 * Variant C gold/finished milestone stop on the transcript spine. Mixed or
 * error/breakout intervals keep the standard ActivityGroup tree. */
export function projectMilestoneStop(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
): TurnPathStop | undefined {
  if (!group.interval || group.silent || group.breakouts?.length) {
    return undefined;
  }
  const visible = group.members.filter((id) => {
    const part = replies[id]?.message.parts[0];
    return !part || workLogBookkeeping(part) !== "completion";
  });
  if (visible.length !== 1) return undefined;
  const reply = replies[visible[0]];
  const activity = singleActivity(reply);
  const kind = activity?.summary?.kind;
  if (
    !activity || activity.tone === "error" ||
    (kind !== "subagent" && kind !== "shell")
  ) return undefined;
  const entity = activity.entity?.label?.trim();
  const label = entity ? `${entity} ${activity.title}` : activity.title;
  const detail = activity.detail?.trim() || group.detail?.trim() || label;
  const preview = detail !== label ? `${label} - ${detail}` : label;
  return {
    id: group.key,
    kind: "finish",
    label,
    preview,
    detail,
    childSessionID: activity.child?.sessionID,
    ...timingFields(reply?.message.time.created),
  };
}

/** Project a background interval into Variant C spine stops:
 * - pure single subagent or shell completion -> 1 gold "finish" stop;
 * - pure permission-only interval (1 or more permissions) -> 1 shield stop per
 *   permission record ("permission-allowed" / "permission-rejected" /
 *   "permission-pending").
 * Mixed, silent, or pending/error breakout intervals stay on ActivityGroup. */
export function projectIntervalStops(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
): TurnPathStop[] {
  if (!group.interval || group.silent) return [];
  const visible = group.members.filter((id) => {
    const part = replies[id]?.message.parts[0];
    return !part || workLogBookkeeping(part) !== "completion";
  });
  if (!visible.length) return [];

  if (!group.breakouts?.length && visible.length === 1) {
    const milestone = projectMilestoneStop(group, replies);
    if (milestone) return [milestone];
  }

  // Pending breakouts and mixed error breakouts stay on ActivityGroup so the
  // pending/failed record stays visible. A V1 single terminal rejected
  // permission breakout maps cleanly onto a red permission-rejected shield stop.
  if (group.breakouts?.length) {
    if (visible.length !== 1) return [];
    const reply = replies[visible[0]];
    const activity = singleActivity(reply);
    if (
      activity?.summary?.kind !== "permission" ||
      !activity.state?.facts?.terminal ||
      permissionStopKind(activity) !== "permission-rejected"
    ) return [];
  }

  const stops: TurnPathStop[] = [];
  for (const id of visible) {
    const reply = replies[id];
    const activity = singleActivity(reply);
    if (activity?.summary?.kind !== "permission") return [];
    const kind = permissionStopKind(activity);
    const title = activity.title.trim() || "Permission";
    const detailText = activity.detail?.trim();
    const label = detailText ? metaList([title, detailText]) : title;
    const paramSummary = activity.parameters?.length
      ? activity.parameters.map((p) => `${p.label}: ${p.value}`).join(", ")
      : undefined;
    const detail = detailText || paramSummary || label;
    const preview = detail !== label ? `${label} - ${detail}` : label;
    stops.push({
      id: visible.length === 1 ? group.key : `${group.key}:${id}`,
      kind,
      label,
      preview,
      detail,
      ...timingFields(reply?.message.time.created),
    });
  }
  return stops;
}

/** Whether a top-level transcript row participates in the continuous spine rail. */
export function isTurnPathChainRow(input: {
  key: string;
  isGap?: boolean;
  isRevert?: boolean;
  isBoundary?: boolean;
  group?: ActivityGroup;
  reply?: TranscriptReply;
  replies: Readonly<Record<string, TranscriptReply>>;
}): boolean {
  if (input.isGap || input.isRevert || input.isBoundary) return false;
  if (input.group) {
    return projectIntervalStops(input.group, input.replies).length > 0;
  }
  if (!input.reply) return false;
  return input.reply.message.role === "assistant";
}

/** Compute whether a row connects to the continuous spine above and/or below. */
export function turnPathRowConnections(
  keys: readonly string[],
  index: number,
  isChainRow: (key: string) => boolean,
): { connectAbove: boolean; connectBelow: boolean } {
  if (index < 0 || index >= keys.length || !isChainRow(keys[index])) {
    return { connectAbove: false, connectBelow: false };
  }
  return {
    connectAbove: index > 0 && isChainRow(keys[index - 1]),
    connectBelow: index + 1 < keys.length && isChainRow(keys[index + 1]),
  };
}

/** Compute whether a transcript row (identified by its row key in `keys`,
 * distinct from `group.key` when they differ) connects to the continuous spine
 * above and/or below. */
export function turnPathRowConnectionsByKey(input: {
  keys: readonly string[];
  rowKey: string;
  isGap?(key: string): boolean;
  revertKey?: string;
  boundaries?: { has(key: string): boolean };
  groups: Readonly<Record<string, ActivityGroup>>;
  replies: Readonly<Record<string, TranscriptReply>>;
}): { connectAbove: boolean; connectBelow: boolean } {
  const index = input.keys.indexOf(input.rowKey);
  return turnPathRowConnections(
    input.keys,
    index,
    (candidate) =>
      isTurnPathChainRow({
        key: candidate,
        isGap: input.isGap?.(candidate),
        isRevert: candidate === input.revertKey,
        isBoundary: input.boundaries?.has(candidate),
        group: input.groups[candidate],
        reply: input.replies[candidate],
        replies: input.replies,
      }),
  );
}
