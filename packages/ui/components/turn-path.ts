// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Activity,
  ExternalPart,
  NativeSource,
  Part,
  SkillCall,
} from "@otk/protocol";
import {
  type ActionControl,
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
  | "skill"
  | "permission-allowed"
  | "permission-rejected"
  | "permission-pending"
  | "error"
  | "finish"
  | "end";

export interface TurnPathSkill {
  name: string;
  text: string;
  directory?: string;
  paths?: string[];
  status: SkillCall["status"];
}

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
  /** Skill payload for dedicated `"skill"` stops. */
  skill?: TurnPathSkill;
  /** Skill payloads in chronological order for a coalesced `"skill"` stop. */
  skills?: readonly TurnPathSkill[];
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
): {
  ordinals: Map<string, number>;
  partsByID: Map<string, Part>;
  firstProse: number;
} {
  const ordinals = new Map<string, number>();
  const partsByID = new Map<string, Part>();
  let index = 0;
  let firstProse = Infinity;
  for (const segment of segments) {
    for (const part of segment.parts) {
      ordinals.set(part.id, index);
      partsByID.set(part.id, part);
      if (part.kind === "text" && firstProse === Infinity) {
        firstProse = index;
      }
      index++;
    }
  }
  return { ordinals, partsByID, firstProse };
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

/** Quiet fallback message when a skill call has not returned text yet or is empty. */
export function skillEmptyMessage(status: TurnPathSkill["status"]): string {
  return status === "pending" || status === "running"
    ? "Skill content is still loading."
    : "No skill content returned.";
}

/** Extract the skill payload when a non-failed single-part WorkRun is a `skill` tool call. */
export function skillStopPayload(
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
): TurnPathSkill | undefined {
  if (run.failed || run.partIDs.length !== 1 || !partsByID) return undefined;
  const part = partsByID.get(run.partIDs[0]);
  if (part?.kind !== "tool" || part.call.tool !== "skill") return undefined;
  const call = part.call;
  const name = call.name.trim() || run.label.trim() || "skill";
  const content = call.outputContent;
  if (content?.kind === "skill") {
    return {
      name,
      text: content.text || call.output || "",
      ...(content.directory ? { directory: content.directory } : {}),
      ...(content.paths.length ? { paths: content.paths } : {}),
      status: call.status,
    };
  }
  const text = content?.kind === "text"
    ? (content.text || call.output || "")
    : (call.output ?? "");
  return {
    name,
    text,
    status: call.status,
  };
}

/** Convert non-thinking WorkRuns into concise Variant C tool/delegation/skill stops. */
export function turnPathRunStop(
  ownerID: string,
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
): TurnPathStop {
  const skill = skillStopPayload(run, partsByID);
  if (skill) {
    return {
      id: `${ownerID}:run:${run.key}`,
      kind: "skill",
      label: skill.name,
      preview: `Load skill ${skill.name}`,
      runKey: run.key,
      skill,
      ...timingFields(run.start, runDuration(run)),
    };
  }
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

/** Coalesce a run of skill loads without crossing any other spine stop. */
export function coalesceSkillStops(
  stops: readonly TurnPathStop[],
): TurnPathStop[] {
  const result: TurnPathStop[] = [];
  for (let start = 0; start < stops.length;) {
    const first = stops[start];
    let end = start + 1;
    if (first.kind === "skill") {
      while (stops[end]?.kind === "skill") end++;
    }
    if (end === start + 1) result.push(first);
    else {
      const run = stops.slice(start, end);
      const skills = run.flatMap((stop) =>
        stop.skills ?? (stop.skill ? [stop.skill] : [])
      );
      const label = skills.map(({ name }) => name).join(", ");
      const startedAt = run.reduce(
        (earliest, stop) => Math.min(earliest, stop.startedAt ?? Infinity),
        Infinity,
      );
      const durationMs = run.every((stop) => stop.durationMs !== undefined)
        ? run.reduce((total, stop) => total + (stop.durationMs ?? 0), 0)
        : undefined;
      result.push({
        id: first.id,
        kind: "skill",
        skills,
        label,
        preview: `Load skills ${label}`,
        ...timingFields(startedAt, durationMs),
      });
    }
    start = end;
  }
  return result;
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
  const { ordinals, partsByID, firstProse } = partOrdinals(input.segments);
  const before: TurnPathStop[] = [];
  const after: TurnPathStop[] = [];
  for (const run of input.runs ?? []) {
    if (run.lane === "thinking" || run.failed) continue;
    const stop = turnPathRunStop(input.ownerID, run, partsByID);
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
  return {
    before: coalesceSkillStops(before),
    reply,
    after: coalesceSkillStops(after),
    end,
  };
}

function singleExternalPart(
  reply: TranscriptReply | undefined,
): ExternalPart | undefined {
  const part: Part | undefined = reply?.message.parts[0];
  return reply?.message.parts.length === 1 && part?.kind === "external"
    ? part
    : undefined;
}

function singleActivity(
  reply: TranscriptReply | undefined,
): Activity | undefined {
  return singleExternalPart(reply)?.activity;
}

export interface PermissionStopEntry {
  activity: Activity;
  source?: NativeSource;
  created?: number;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function collectStringList(value: unknown, into: string[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && !into.includes(trimmed)) into.push(trimmed);
  }
}

function collectParamTargets(value: string, into: string[]): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        collectStringList(parsed, into);
        return;
      }
    } catch {
      // Fall through to comma-separated target parsing.
    }
  }
  for (const item of trimmed.split(/,\s*/)) {
    const clean = item.trim();
    if (clean && !into.includes(clean)) into.push(clean);
  }
}

function parseSourceRecord(
  source: NativeSource | undefined,
): Record<string, unknown> | undefined {
  for (const raw of [source?.payload, source?.preview]) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON or truncated previews.
    }
  }
  return undefined;
}

/** Extract unique granted target/pattern strings from a permission activity's
 * parameters or, for historical records, its retained native source payload. */
export function permissionStopTargets(
  activity: Activity,
  source?: NativeSource,
): string[] {
  const targets: string[] = [];
  for (const param of activity.parameters ?? []) {
    const key = param.key.toLowerCase();
    if (key === "patterns" || key === "resources") {
      collectParamTargets(param.value, targets);
    }
  }
  if (targets.length) return targets;
  const parsed = parseSourceRecord(source);
  if (!parsed) return targets;
  const request = objectRecord(parsed.request);
  const eventData = objectRecord(objectRecord(parsed.event)?.data);
  for (const holder of [request, parsed, eventData]) {
    if (!holder) continue;
    collectStringList(holder.patterns, targets);
    collectStringList(holder.resources, targets);
  }
  return targets;
}

/** Build the unfolded inline detail text for one or more consecutive identical
 * permission stops, preferring real granted targets/patterns plus actor/outcome
 * metadata over repeating the pill's bare detail label. */
export function permissionStopDetail(
  entries: readonly PermissionStopEntry[],
): string {
  if (!entries.length) return "";
  const first = entries[0].activity;
  const kind = permissionStopKind(first);
  const title = first.title.trim() || "Permission";
  const detailText = first.detail?.trim();
  const baseLabel = detailText ? metaList([title, detailText]) : title;

  const targets: string[] = [];
  const actors: string[] = [];
  const outcomes: string[] = [];
  const extraParams: string[] = [];
  const pushUnique = (list: string[], value: string | undefined) => {
    const clean = value?.trim();
    if (clean && !list.includes(clean)) list.push(clean);
  };

  for (const entry of entries) {
    for (const target of permissionStopTargets(entry.activity, entry.source)) {
      pushUnique(targets, target);
    }
    let sawActor = false;
    let sawOutcome = false;
    for (const param of entry.activity.parameters ?? []) {
      const key = param.key.toLowerCase();
      if (key === "patterns" || key === "resources" || key === "requestid") {
        continue;
      }
      if (key === "actor") {
        sawActor = true;
        pushUnique(actors, param.value);
      } else if (key === "outcome") {
        sawOutcome = true;
        pushUnique(outcomes, param.value);
      } else {
        const clean = param.value.trim();
        if (clean) pushUnique(extraParams, `${param.label}: ${clean}`);
      }
    }
    if (!sawActor || !sawOutcome) {
      const parsed = parseSourceRecord(entry.source);
      const event = objectRecord(parsed?.event);
      const eventData = objectRecord(event?.data);
      const eventMeta = objectRecord(event?.metadata);
      if (!sawActor) {
        const actor = typeof eventData?.actor === "string"
          ? eventData.actor
          : typeof eventMeta?.actor === "string"
          ? eventMeta.actor
          : undefined;
        pushUnique(actors, actor);
      }
      if (!sawOutcome) {
        const reply = typeof eventData?.reply === "string"
          ? eventData.reply
          : undefined;
        pushUnique(outcomes, reply);
      }
    }
  }

  const countNoun = kind === "permission-rejected"
    ? "rejections"
    : kind === "permission-pending"
    ? "pending"
    : "grants";
  const countPrefix = entries.length > 1
    ? `${entries.length} ${countNoun}`
    : undefined;

  const facts: string[] = [];
  if (targets.length) facts.push(targets.join(", "));
  if (extraParams.length) facts.push(extraParams.join(", "));
  if (actors.length) facts.push(`actor: ${actors.join(", ")}`);
  if (outcomes.length) facts.push(`outcome: ${outcomes.join(", ")}`);

  if (facts.length) {
    return metaList([countPrefix, ...facts]);
  }

  const paramSummary = first.parameters?.length
    ? first.parameters.map((p) => `${p.label}: ${p.value}`).join(", ")
    : undefined;
  const fallback = detailText || paramSummary || baseLabel;
  return metaList([countPrefix, fallback]);
}

function permissionRunTiming(
  entries: readonly PermissionStopEntry[],
): Pick<TurnPathStop, "startedAt" | "durationMs"> {
  const times = entries
    .map((entry) => entry.created)
    .filter((at): at is number => at !== undefined && Number.isFinite(at));
  if (!times.length) return {};
  const startedAt = times[0];
  const last = times[times.length - 1];
  const span = last - startedAt;
  return timingFields(startedAt, span > 0 ? span : undefined);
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
 * - pure permission-only interval (1 or more permissions) -> shield stops
 *   ("permission-allowed" / "permission-rejected" / "permission-pending"),
 *   collapsing consecutive identical (kind, label) records into one "(N)" stop.
 * Mixed, silent, or pending/error breakout intervals stay on ActivityGroup. */
export function projectIntervalStops(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
  onMember?: (key: string, stopID: string) => void,
): TurnPathStop[] {
  if (!group.interval || group.silent) return [];
  const visible = group.members.filter((id) => {
    const part = replies[id]?.message.parts[0];
    return !part || workLogBookkeeping(part) !== "completion";
  });
  if (!visible.length) return [];

  if (!group.breakouts?.length && visible.length === 1) {
    const milestone = projectMilestoneStop(group, replies);
    if (milestone) {
      onMember?.(visible[0], milestone.id);
      return [milestone];
    }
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

  const runs: {
    memberKeys: string[];
    kind: "permission-allowed" | "permission-rejected" | "permission-pending";
    baseLabel: string;
    entries: PermissionStopEntry[];
  }[] = [];
  for (const id of visible) {
    const reply = replies[id];
    const part = singleExternalPart(reply);
    const activity = part?.activity;
    if (activity?.summary?.kind !== "permission") return [];
    const kind = permissionStopKind(activity);
    const title = activity.title.trim() || "Permission";
    const detailText = activity.detail?.trim();
    const baseLabel = detailText ? metaList([title, detailText]) : title;
    const entry: PermissionStopEntry = {
      activity,
      source: part?.source ?? reply?.message.source,
      created: reply?.message.time.created,
    };
    const previous = runs.at(-1);
    if (
      previous && previous.kind === kind && previous.baseLabel === baseLabel
    ) {
      previous.entries.push(entry);
      previous.memberKeys.push(id);
    } else {
      runs.push({ memberKeys: [id], kind, baseLabel, entries: [entry] });
    }
  }
  return runs.map((run) => {
    const count = run.entries.length;
    const label = count > 1 ? `${run.baseLabel} (${count})` : run.baseLabel;
    const detail = permissionStopDetail(run.entries);
    const preview = detail !== label ? `${label} - ${detail}` : label;
    const id = runs.length === 1
      ? group.key
      : `${group.key}:${run.memberKeys[0]}`;
    for (const member of run.memberKeys) onMember?.(member, id);
    return {
      id,
      kind: run.kind,
      label,
      preview,
      detail,
      ...permissionRunTiming(run.entries),
    };
  });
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
  if (input.key.startsWith("silent-turns:")) return true;
  if (input.group) {
    return projectIntervalStops(input.group, input.replies).length > 0;
  }
  if (!input.reply) return false;
  return input.reply.message.role === "assistant";
}

export interface TurnPathRowConnections {
  connectAbove: boolean;
  connectBelow: boolean;
}

/** Value equality for memoized row spine connections so unchanged booleans stay quiet. */
export function equalTurnPathConnections(
  a: TurnPathRowConnections,
  b: TurnPathRowConnections,
): boolean {
  return a.connectAbove === b.connectAbove &&
    a.connectBelow === b.connectBelow;
}

/** Stable ActionControl identity for TurnPath bead/link buttons. */
export function turnPathStopAction(run: () => void): ActionControl {
  return {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run: () => {
      run();
      return Promise.resolve({ kind: "shown" });
    },
  };
}

/** Compute whether a row connects to the continuous spine above and/or below. */
export function turnPathRowConnections(
  keys: readonly string[],
  index: number,
  isChainRow: (key: string) => boolean,
): TurnPathRowConnections {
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
}): TurnPathRowConnections {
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
