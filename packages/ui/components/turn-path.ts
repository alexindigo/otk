// SPDX-License-Identifier: LGPL-3.0-only
import type { Activity, Part } from "@otk/protocol";
import {
  type ActivityGroup,
  type TranscriptReply,
  workLogBookkeeping,
} from "@otk/client";
import type { WorkRun } from "./work-log.ts";

export type TurnPathKind = "reply" | "tool" | "finish" | "end";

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
}): ReplyTurnPath {
  const { ordinals, firstProse } = partOrdinals(input.segments);
  const before: TurnPathStop[] = [];
  const after: TurnPathStop[] = [];
  for (const run of input.runs ?? []) {
    if (run.lane === "thinking") continue;
    const stop = turnPathRunStop(input.ownerID, run);
    if (runPosition(run, ordinals) < firstProse) before.push(stop);
    else after.push(stop);
  }
  const snippet = input.replyPreview?.trim().split(/\r?\n/)[0]?.slice(0, 120);
  const reply: TurnPathStop = {
    id: `${input.ownerID}:reply`,
    kind: "reply",
    label: "Reply",
    preview: snippet ? `Reply - ${snippet}` : "Assistant reply",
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
  };
}
