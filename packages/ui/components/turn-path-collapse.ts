// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActivityGroup,
  TranscriptAnchor,
  TranscriptReply,
  WindowAnchor,
} from "@otk/client";
import { countLabel, segmentDuration } from "@otk/client";
import { isAssistantTerminal } from "@otk/protocol";
import {
  projectIntervalStops,
  projectReplyTurnPath,
  turnPathErrorStop,
  type TurnPathStop,
} from "./turn-path.ts";
import type { WorkRuns } from "./work-log.ts";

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
  stops: Iterable<Pick<TurnPathStop, "kind" | "skills" | "completion">>,
): TurnPathBadge[] {
  const counts = new Map<TurnPathStop["kind"], number>();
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

export function shouldCompactTurnSteps(input: {
  stops: readonly Pick<TurnPathStop, "kind" | "skills">[];
  terminal: boolean;
  pending: boolean;
  live: boolean;
  seen: boolean;
}): boolean {
  return input.terminal && !input.pending && !input.live && input.seen &&
    input.stops.reduce((count, stop) => count + turnPathStopCount(stop), 0) >=
      2;
}

export function summarizeTurnStepStops(
  stops: readonly Pick<
    TurnPathStop,
    "kind" | "skills" | "durationMs" | "completion"
  >[],
) {
  const steps = stops.filter((stop) => !stop.completion);
  return {
    count: steps.reduce((count, stop) => count + turnPathStopCount(stop), 0),
    durationMs: sumKnown(steps.map((stop) => stop.durationMs)),
    badges: aggregateTurnPathBadges(steps),
  };
}

type SilentTurnWork = Pick<WorkRuns, "actions" | "failed" | "runs" | "live">;
interface ProtectedRows {
  progressID?: string;
  confirmationID?: string;
  revertKey?: string;
}

export function isCollapsibleSilentTurn(
  input: ProtectedRows & {
    reply: TranscriptReply;
    work: SilentTurnWork | undefined;
    recovery?: boolean;
    seen: boolean;
  },
): boolean {
  const { reply, work } = input;
  const status = reply.runStatus?.state;
  return input.seen && isAssistantTerminal(reply.message) &&
    !reply.pending && !work?.live && (work?.actions ?? 0) > 0 &&
    status !== "running" && status !== "retrying" && status !== "failed" &&
    !input.recovery && input.revertKey !== reply.key &&
    !reply.messageIDs.some((id) =>
      id === input.progressID || id === input.confirmationID
    ) &&
    !reply.segments.some((segment) =>
      segment.parts.some((part) => part.kind === "text")
    );
}

export function isFoldableIntervalRow(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
  stops: readonly TurnPathStop[] = projectIntervalStops(group, replies),
): boolean {
  return !group.breakouts?.length && stops.length > 0 &&
    stops.every(({ kind }) =>
      kind === "permission-allowed" || kind === "finish" ||
      kind === "skill" || kind === "event"
    ) &&
    group.members.every((key) => replies[key] && !replies[key].pending);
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
  // Segments carry time but no cost. The reply header is local to this split
  // run; the digest keyed by replyTo belongs to the whole user turn.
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

interface FoldMember {
  fold: SilentTurnFold;
  turn: SilentTurn;
}
interface SilentTurnProjection {
  keys: readonly string[];
  folds: ReadonlyMap<string, SilentTurnFold>;
  members: ReadonlyMap<string, FoldMember>;
  unseenReplyKey?: string;
}

function sumKnown(items: readonly (number | undefined)[]): number | undefined {
  let total = 0;
  for (const value of items) {
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
}

/** Replace only the display keys. Native replies and interval rows keep their
 * identity and are rendered by the same transcript renderer when disclosed. */
export function projectSilentTurnFolds(
  input: ProtectedRows & {
    keys: readonly string[];
    replies: Readonly<Record<string, TranscriptReply>>;
    groups: Readonly<Record<string, ActivityGroup>>;
    work(key: string): SilentTurnWork | undefined;
    usage?(reply: TranscriptReply): UsageFacts;
    recovery?(reply: TranscriptReply): boolean;
    sessionUnseen?: boolean;
  },
): SilentTurnProjection {
  const keys: string[] = [];
  const folds = new Map<string, SilentTurnFold>();
  const members = new Map<string, FoldMember>();
  const { replies } = input;
  // Supervision covers the latest terminal reply, which can precede a new
  // pending reply or background rows. Folding never acknowledges that finish.
  const unseen = input.sessionUnseen
    ? input.keys.findLast((key) => {
      const reply = replies[key];
      return reply && isAssistantTerminal(reply.message);
    })
    : undefined;
  let turns: SilentTurn[] = [];
  let runStops: TurnPathStop[] = [];
  let intervals: string[] = [];
  let intervalStops: TurnPathStop[] = [];

  function flush() {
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
        for (const key of turn.rowKeys) members.set(key, { fold, turn });
      }
    } else if (turns.length) keys.push(...turns[0].rowKeys);
    keys.push(...intervals);
    turns = [];
    runStops = [];
    intervals = [];
    intervalStops = [];
  }

  for (const key of input.keys) {
    const group = input.groups[key];
    if (group && key !== input.revertKey) {
      const stops = projectIntervalStops(group, replies);
      if (isFoldableIntervalRow(group, replies, stops)) {
        intervals.push(key);
        intervalStops.push(...stops);
        continue;
      }
    }
    const reply = replies[key];
    const work = reply?.message.role === "assistant"
      ? input.work(key)
      : undefined;
    if (
      !reply || !work || !isCollapsibleSilentTurn({
        ...input,
        reply,
        work,
        seen: key !== unseen,
        recovery: input.recovery?.(reply),
      })
    ) {
      flush();
      keys.push(key);
      continue;
    }
    const path = projectReplyTurnPath({
      ownerID: key,
      segments: reply.segments,
      runs: work.runs,
    });
    const errors = work.failed.map((run) => turnPathErrorStop(key, run));
    const stops = [...intervalStops, ...path.before, ...path.after, ...errors];
    turns.push({
      key,
      rowKeys: [...intervals, key],
      startedAt: reply.segments.find((segment) =>
        segment.time
      )?.time?.created ??
        reply.message.time.created,
      actions: work.actions,
      errors: errors.length,
      badges: aggregateTurnPathBadges(stops),
      ...input.usage?.(reply),
    });
    runStops.push(...stops);
    intervals = [];
    intervalStops = [];
  }
  flush();
  return {
    keys: folds.size ? keys : input.keys,
    folds,
    members,
    unseenReplyKey: unseen,
  };
}

/** Accessible name and tooltip for a folded run of silent turns. */
export function silentTurnFoldLabel(turns: number): string {
  return countLabel(turns, "silent turn");
}
