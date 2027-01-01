// SPDX-License-Identifier: LGPL-3.0-only
import { tryParseJson } from "@otk/json";
import { activityWorkKind } from "@otk/protocol";
import type {
  Activity,
  ExternalPart,
  NativeSource,
  Part,
  PublicFailure,
  RunStatus,
  SkillCall,
  ToolCall,
} from "@otk/protocol";
import type { ActionControl } from "./commands.ts";
import type { ActivityGroup } from "./activity-spans.ts";
import { elapsed, metaList } from "./format.ts";
import { passiveRecord, workLogBookkeeping } from "./record-folds.ts";
import type { TranscriptReply } from "./transcript-projection.ts";
import { blocksText } from "./blocks-text.ts";
import { toolStopDetails, type TurnPathToolDetail } from "./external-tool.ts";

interface WorkRun {
  key: string;
  lane: "thinking" | "action" | "delegation";
  label: string;
  partIDs: readonly string[];
  start?: number;
  end?: number;
  live?: boolean;
  failed: boolean;
  failureReason?: string;
  failure?: PublicFailure;
  repeatedFailure?: { readonly caption: string };
  child?: string;
  agent?: string;
}

export type TurnPathExecutionState = "live" | "completed" | "failed";

export type TurnPathKind =
  | "reply"
  | "tool"
  | "tool-shell"
  | "tool-read"
  | "tool-edit"
  | "tool-search"
  | "tool-fetch"
  | "tool-delegate"
  | "tool-todo"
  | "tool-question"
  | "skill"
  | "permission-allowed"
  | "permission-rejected"
  | "permission-pending"
  | "error"
  | "finish"
  | "event"
  | "end";

/** Classify only the neutral protocol vocabulary, never native tool names. */
export function toolCallTurnPathKind(
  call: Pick<ToolCall, "tool">,
): TurnPathKind {
  switch (call.tool) {
    case "bash":
      return "tool-shell";
    case "read":
      return "tool-read";
    case "edit":
    case "write":
    case "patch":
      return "tool-edit";
    case "search":
    case "websearch":
      return "tool-search";
    case "fetch":
      return "tool-fetch";
    case "task":
      return "tool-delegate";
    case "todo":
      return "tool-todo";
    case "question":
      return "tool-question";
    case "skill":
      return "skill";
    default:
      return "tool";
  }
}

/** Delegations take priority; mixed coalesced categories retain a generic bead. */
export function workRunTurnPathKind(
  run: Pick<WorkRun, "lane" | "child" | "partIDs">,
  partsByID?: ReadonlyMap<string, Part>,
): TurnPathKind {
  if (run.lane === "delegation" || run.child) return "tool-delegate";
  let kind: TurnPathKind | undefined;
  for (const id of run.partIDs) {
    const part = partsByID?.get(id);
    if (part?.kind !== "tool") continue;
    const next = toolCallTurnPathKind(part.call);
    if (kind !== undefined && kind !== next) return "tool";
    kind = next;
  }
  return kind ?? "tool";
}

/** Shared family check for tool summary details and duration accounting. */
export function isToolTurnPathKind(kind: TurnPathKind): boolean {
  return kind === "tool" || kind.startsWith("tool-");
}

export interface TurnPathSkill {
  name: string;
  text: string;
  directory?: string;
  paths?: string[];
  status: SkillCall["status"];
  collapsed?: true;
  messageID?: string;
  partID?: string;
}

export interface TurnPathCollapsedPart {
  messageID?: string;
  partID: string;
}

export interface TurnPathStop {
  id: string;
  kind: TurnPathKind;
  /** Short human-readable label rendered on chips or accessible names. */
  label: string;
  /** Hover / focus preview text shown through OTK's shared TooltipHost. */
  preview: string;
  /** Optional detail unfolded inline below a chip. */
  detail?: string;
  /** Structured input and output previews for the run's tool calls. */
  toolDetails?: readonly TurnPathToolDetail[];
  /** Collapsed tool parts whose full details fetch on demand when expanded. */
  collapsedParts?: readonly TurnPathCollapsedPart[];
  /** Native facts for the existing record detail and source renderers. */
  records?: readonly TurnPathRecord[];
  memberIDs?: readonly string[];
  /** Mixed intervals retain footer evidence without counting it as a step. */
  completion?: boolean;
  /** Underlying WorkRun key for action/delegation stops. */
  runKey?: string;
  /** Child session link for milestone stops when available. */
  childSessionID?: string;
  /** Skill payload for dedicated `"skill"` stops. */
  skill?: TurnPathSkill;
  /** Skill payloads in chronological order for a coalesced `"skill"` stop. */
  skills?: readonly TurnPathSkill[];
  /** Explicit neutral execution state carried from WorkRun or context Activity. */
  executionState?: TurnPathExecutionState;
  /** Explicit underlying occurrence count (tool parts, records, or skills). */
  occurrenceCount?: number;
  /** Real start timestamp (epoch ms) when known. */
  startedAt?: number;
  /** Real elapsed duration in ms when known. */
  durationMs?: number;
}

export interface TurnPathRecord {
  messageID: string;
  time: number;
  part: Part;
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

function toolRunTiming(
  run: Pick<WorkRun, "start" | "end" | "partIDs">,
  partsByID?: ReadonlyMap<string, Part>,
): Pick<TurnPathStop, "startedAt" | "durationMs"> {
  const directDuration = runDuration(run);
  if (run.start !== undefined && directDuration !== undefined) {
    return timingFields(run.start, directDuration);
  }
  let minStart = run.start ?? Infinity;
  let maxEnd = run.end ?? -Infinity;
  let summedParts = 0;
  let hasPartDuration = false;
  if (partsByID) {
    for (const id of run.partIDs) {
      const part = partsByID.get(id);
      if (part?.kind !== "tool") continue;
      const { start, end } = part.call.time;
      if (start !== undefined && Number.isFinite(start)) {
        minStart = Math.min(minStart, start);
      }
      if (end !== undefined && Number.isFinite(end)) {
        maxEnd = Math.max(maxEnd, end);
      }
      if (
        start !== undefined && end !== undefined &&
        Number.isFinite(start) && Number.isFinite(end)
      ) {
        summedParts += Math.max(0, end - start);
        hasPartDuration = true;
      }
    }
  }
  const startedAt = Number.isFinite(minStart) ? minStart : undefined;
  const durationMs = directDuration ??
    (Number.isFinite(minStart) && Number.isFinite(maxEnd)
      ? Math.max(0, maxEnd - minStart)
      : hasPartDuration
      ? summedParts
      : undefined);
  return timingFields(startedAt, durationMs);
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
  messageIDs: Map<string, string>;
  partTimes: Map<string, number>;
  firstProse: number;
} {
  const ordinals = new Map<string, number>();
  const partsByID = new Map<string, Part>();
  const messageIDs = new Map<string, string>();
  const partTimes = new Map<string, number>();
  let index = 0;
  let firstProse = Infinity;
  for (const segment of segments) {
    const created = segment.created ?? segment.time?.created;
    for (const part of segment.parts) {
      ordinals.set(part.id, index);
      partsByID.set(part.id, part);
      messageIDs.set(part.id, segment.messageID);
      if (created !== undefined) partTimes.set(part.id, created);
      if (part.kind === "text" && firstProse === Infinity) {
        firstProse = index;
      }
      index++;
    }
  }
  return { ordinals, partsByID, messageIDs, partTimes, firstProse };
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

/** A failed tool is not a failed agent turn. Later model activity is recovery;
 * otherwise only a failed turn or a retained non-tool execution failure stops it. */
export function isExecutionStoppingRunFailure(
  run: WorkRun,
  context: {
    runStatus?: RunStatus;
    hasLaterActivity: boolean;
    hasProseAfter: boolean;
  },
): boolean {
  if (!run.failed || context.hasLaterActivity || context.hasProseAfter) {
    return false;
  }
  return context.runStatus?.state === "failed" || !!run.failure;
}

/** Final source ordinal of a WorkRun in `ordinals`, or -1 when none of its
 * parts appear in those segments. */
export function runLastSegmentOrdinal(
  run: Pick<WorkRun, "partIDs">,
  ordinals: ReadonlyMap<string, number>,
): number {
  return run.partIDs.reduce(
    (position, id) => Math.max(position, ordinals.get(id) ?? -1),
    -1,
  );
}

/** The shared owner of which failed runs belong outside the chronological steps.
 * Compare against the final part of a grouped run, not its first occurrence.
 * Native bookkeeping is not evidence that the model continued. */
export function selectExecutionStoppingFailures<T extends WorkRun>(
  runs: readonly T[],
  context: {
    runStatus?: RunStatus;
    segments: readonly TranscriptReply["segments"][number][];
  },
): T[] {
  const parts = context.segments.flatMap((segment) => segment.parts);
  const ordinals = new Map<string, number>();
  let lastProse = -1;
  let lastActivity = -1;
  for (const [index, part] of parts.entries()) {
    ordinals.set(part.id, index);
    if (part.kind === "text") lastProse = index;
    if (
      part.kind === "tool" || part.kind === "reasoning" ||
      part.kind === "external" && !!part.activity &&
        !workLogBookkeeping(part) && !passiveRecord(part.activity)
    ) lastActivity = index;
  }
  return runs.filter((run) => {
    if (!run.failed) return false;
    const last = runLastSegmentOrdinal(run, ordinals);
    if (run.partIDs.length > 0 && last < 0) return false;
    return isExecutionStoppingRunFailure(run, {
      runStatus: context.runStatus,
      hasProseAfter: last >= 0 && lastProse > last,
      hasLaterActivity: last >= 0 && lastActivity > last,
    });
  });
}

/** Quiet fallback message when a skill call has not returned text yet or is empty. */
export function skillEmptyMessage(status: TurnPathSkill["status"]): string {
  return status === "pending" || status === "running"
    ? "Skill content is still loading."
    : "No skill content returned.";
}

/** Extract rendered text, base directory, and file paths from a skill tool call. */
export function skillCallFields(
  call: ToolCall,
): Pick<TurnPathSkill, "text" | "directory" | "paths"> | undefined {
  if (call.tool !== "skill") return undefined;
  const content = call.outputContent;
  if (content?.kind === "skill") {
    return {
      text: content.text || call.output || "",
      ...(content.directory ? { directory: content.directory } : {}),
      ...(content.paths.length ? { paths: content.paths } : {}),
    };
  }
  const text = content?.kind === "text"
    ? (content.text || call.output || "")
    : (call.output ?? "");
  return { text };
}

/** Extract the skill payload when a non-failed single-part WorkRun is a `skill` tool call. */
export function skillStopPayload(
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
  messageIDs?: ReadonlyMap<string, string>,
): TurnPathSkill | undefined {
  if (run.failed || run.partIDs.length !== 1 || !partsByID) return undefined;
  const part = partsByID.get(run.partIDs[0]);
  if (part?.kind !== "tool" || part.call.tool !== "skill") return undefined;
  const call = part.call;
  const name = call.name.trim() || run.label.trim() || "skill";
  const fields = skillCallFields(call) ?? { text: "" };
  const messageID = messageIDs?.get(part.id);
  return {
    name,
    ...fields,
    status: call.status,
    ...(call.collapsed
      ? {
        collapsed: true as const,
        partID: part.id,
        ...(messageID ? { messageID } : {}),
      }
      : {}),
  };
}

function projectExternalRunStops(
  ownerID: string,
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
  messageIDs?: ReadonlyMap<string, string>,
  partTimes?: ReadonlyMap<string, number>,
): TurnPathStop[] | undefined {
  if (!partsByID || !run.partIDs.length) return undefined;
  const matched = run.partIDs.flatMap((id) => {
    const part = partsByID.get(id);
    return part ? [{ id, part }] : [];
  });
  if (
    !matched.length || !matched.every(({ part }) => part.kind === "external")
  ) {
    return undefined;
  }
  return matched.map(({ id, part }) => {
    const messageID = messageIDs?.get(id) ?? ownerID;
    const created = partTimes?.get(id) ?? run.start;
    const stop = projectContextPartsStop({
      id: messageID,
      stopID: `${ownerID}:part:${part.id}`,
      parts: [part],
      created,
      source: part.kind === "external" ? part.source : undefined,
    });
    return { ...stop, runKey: run.key };
  });
}

/** Project in-turn external context parts (such as absorbed mid-turn `system`
 * and settled `permission` records) through the same context-record classifier
 * and adjacent coalescing used by standalone intervals. */
export function turnPathRunStops(
  ownerID: string,
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
  messageIDs?: ReadonlyMap<string, string>,
  partTimes?: ReadonlyMap<string, number>,
): TurnPathStop[] {
  const external = projectExternalRunStops(
    ownerID,
    run,
    partsByID,
    messageIDs,
    partTimes,
  );
  if (external) return coalesceTurnPathStops(external);
  return [turnPathRunStop(ownerID, run, partsByID, messageIDs, partTimes)];
}

function aggregateExecutionState(
  stops: readonly Pick<TurnPathStop, "executionState">[],
): TurnPathExecutionState {
  if (stops.some((stop) => stop.executionState === "failed")) return "failed";
  if (stops.some((stop) => stop.executionState === "live")) return "live";
  return "completed";
}

function workRunExecutionState(
  run: Pick<WorkRun, "failed" | "live" | "partIDs">,
  partsByID?: ReadonlyMap<string, Part>,
): TurnPathExecutionState {
  if (run.failed) return "failed";
  if (run.live) return "live";
  if (partsByID) {
    for (const id of run.partIDs) {
      const part = partsByID.get(id);
      if (part?.kind === "tool") {
        const status: string = part.call.status;
        if (
          status === "running" || status === "pending" || status === "streaming"
        ) {
          return "live";
        }
      }
    }
  }
  return "completed";
}

/** Convert non-thinking WorkRuns into concise Variant C tool/delegation/skill stops. */
export function turnPathRunStop(
  ownerID: string,
  run: WorkRun,
  partsByID?: ReadonlyMap<string, Part>,
  messageIDs?: ReadonlyMap<string, string>,
  partTimes?: ReadonlyMap<string, number>,
): TurnPathStop {
  const external = projectExternalRunStops(
    ownerID,
    run,
    partsByID,
    messageIDs,
    partTimes,
  );
  if (external) return coalesceTurnPathStops(external)[0];
  const occurrenceCount = Math.max(1, run.partIDs.length);
  const skill = skillStopPayload(run, partsByID, messageIDs);
  if (skill) {
    const executionState: TurnPathExecutionState = run.failed
      ? "failed"
      : run.live || skill.status === "running" || skill.status === "pending"
      ? "live"
      : "completed";
    return {
      id: `${ownerID}:run:${run.key}`,
      kind: "skill",
      label: skill.name,
      preview: `Load skill ${skill.name}`,
      runKey: run.key,
      skill,
      executionState,
      occurrenceCount,
      ...toolRunTiming(run, partsByID),
    };
  }
  const agent = run.agent ? capitalize(run.agent) : undefined;
  const label = run.label.trim() || (agent ?? "Action");
  const detail = agent && !label.toLowerCase().startsWith(agent.toLowerCase())
    ? `${agent} - ${label}`
    : label;
  const countSuffix = run.partIDs.length > 1 ? ` (${run.partIDs.length})` : "";
  const chipLabel = `${label}${countSuffix}`;
  const collapsedParts: TurnPathCollapsedPart[] = [];
  const toolDetails = run.partIDs.flatMap((id) => {
    const part = partsByID?.get(id);
    if (part?.kind === "tool" && part.call.collapsed) {
      const messageID = messageIDs?.get(id);
      collapsedParts.push({
        partID: id,
        ...(messageID ? { messageID } : {}),
      });
    }
    const block = part?.kind === "tool"
      ? toolStopDetails(part.call)
      : undefined;
    return block ? [block] : [];
  });
  const preview = `${detail}${countSuffix}`;
  const note = run.failureReason
    ? `${detail} - ${run.failureReason}`
    : (!toolDetails.length && !collapsedParts.length) || run.child
    ? preview
    : undefined;
  return {
    id: `${ownerID}:run:${run.key}`,
    kind: workRunTurnPathKind(run, partsByID),
    label: chipLabel,
    preview,
    ...(note ? { detail: note } : {}),
    ...(toolDetails.length ? { toolDetails } : {}),
    ...(collapsedParts.length ? { collapsedParts } : {}),
    runKey: run.key,
    childSessionID: run.child,
    executionState: workRunExecutionState(run, partsByID),
    occurrenceCount,
    ...toolRunTiming(run, partsByID),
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
    executionState: "failed",
    occurrenceCount: Math.max(1, run.partIDs.length),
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
        executionState: aggregateExecutionState(run),
        occurrenceCount: skills.length,
        ...timingFields(startedAt, durationMs),
      });
    }
    start = end;
  }
  return result;
}

/** Project the reply's terminal spine stop (orange square beside the footer).
 * Tail replies always emit the end anchor so the vertical spine bounds every
 * response down to its footer; non-tail split slices emit it only when they
 * render an inline WorkStrip. */
export function projectReplyEndStop(input: {
  ownerID: string;
  isTailRun?: boolean;
  showWorkStrip?: boolean;
  workSummary?: string;
  workActionText?: string;
  startedAt?: number;
  durationMs?: number;
}): TurnPathStop | undefined {
  const isTailRun = input.isTailRun !== false;
  if (!isTailRun && !input.showWorkStrip) return undefined;
  const timing = timingFields(input.startedAt, input.durationMs);
  if (input.showWorkStrip) {
    const workDetail = input.workSummary?.trim() ||
      (input.workActionText
        ? `Work log - ${input.workActionText}`
        : "Open turn work log");
    return {
      id: `${input.ownerID}:end`,
      kind: "end",
      label: "Work log",
      preview: `Turn path - ${workDetail}`,
      ...timing,
    };
  }
  return {
    id: `${input.ownerID}:end`,
    kind: "end",
    label: "End of reply",
    preview: "End of reply",
    ...timing,
  };
}

/** Gate end-bead click activation strictly to replies with a Work log strip. */
export function replyEndBeadClick(
  showWorkStrip: boolean | undefined,
  openRunWork: (() => void) | undefined,
): (() => void) | undefined {
  return showWorkStrip ? openRunWork : undefined;
}

/** Whether ReplyRunStatus renders a visible run-status row for `status`.
 * Mirrors `runStatusFeedback` without importing verdict copy into views. */
export function hasVisibleRunStatus(
  status: Pick<RunStatus, "state"> | undefined,
): boolean {
  return status?.state === "retrying" || status?.state === "failed";
}

export interface ReplySpineLink {
  /** True when no bead or external chain sits above this row/section. */
  first: boolean;
  /** True when no bead or external chain sits below this row/section. */
  last: boolean;
  /** True when a bead or external chain connects from above (`!first`). */
  connectAbove: boolean;
  /** True when a bead or external chain connects below (`!last`). */
  connectBelow: boolean;
  /** True only on the final rendered row of the message when `connectBelow` is set externally. */
  tailMessageGap: boolean;
}

export interface ReplySpinePassthroughLink extends ReplySpineLink {
  /** True only when a vertical rail both enters from above and continues below. */
  rail: boolean;
}

export interface ReplySpineTopology {
  before: ReplySpineLink;
  reply: ReplySpineLink;
  after: ReplySpineLink;
  questions: readonly ReplySpineLink[];
  endFailedRuns: readonly ReplySpineLink[];
  runLine: ReplySpinePassthroughLink;
  end: ReplySpineLink;
  hasAnyRow: boolean;
}

/** Single ordered spine-connectivity owner for every row inside an assistant
 * reply: `before` -> `reply` -> `after` -> `questions` -> `endFailedRuns` ->
 * passthrough `runLine` -> `end`.
 *
 * Bead-owning sections anchor the rail; `runLine` is a passthrough row that
 * bridges the rail only when beads or external links exist on both sides, so
 * neither `runLine` nor `end` can ever leak a dangling upward hairline. */
export function replySpineTopology(input: {
  connectAbove?: boolean;
  connectBelow?: boolean;
  beforeCount: number;
  hasReplyRow: boolean;
  afterCount: number;
  questionCount: number;
  endFailedCount: number;
  hasRunLine: boolean;
  hasEndRow: boolean;
}): ReplySpineTopology {
  const extAbove = !!input.connectAbove;
  const extBelow = !!input.connectBelow;
  const counts = {
    before: Math.max(0, input.beforeCount),
    reply: input.hasReplyRow ? 1 : 0,
    after: Math.max(0, input.afterCount),
    questions: Math.max(0, input.questionCount),
    endFailedRuns: Math.max(0, input.endFailedCount),
    runLine: input.hasRunLine ? 1 : 0,
    end: input.hasEndRow ? 1 : 0,
  };
  const totalRows = counts.before + counts.reply + counts.after +
    counts.questions + counts.endFailedRuns + counts.runLine + counts.end;

  const beadsBefore = {
    before: 0,
    reply: counts.before,
    after: counts.before + counts.reply,
    questions: counts.before + counts.reply + counts.after,
    endFailedRuns: counts.before + counts.reply + counts.after +
      counts.questions,
    runLine: counts.before + counts.reply + counts.after +
      counts.questions + counts.endFailedRuns,
    end: counts.before + counts.reply + counts.after +
      counts.questions + counts.endFailedRuns,
  };
  const beadsAfter = {
    before: counts.reply + counts.after + counts.questions +
      counts.endFailedRuns + counts.end,
    reply: counts.after + counts.questions + counts.endFailedRuns +
      counts.end,
    after: counts.questions + counts.endFailedRuns + counts.end,
    questions: counts.endFailedRuns + counts.end,
    endFailedRuns: counts.end,
    runLine: counts.end,
    end: 0,
  };
  const rowsAfter = {
    before: counts.reply + counts.after + counts.questions +
      counts.endFailedRuns + counts.runLine + counts.end,
    reply: counts.after + counts.questions + counts.endFailedRuns +
      counts.runLine + counts.end,
    after: counts.questions + counts.endFailedRuns + counts.runLine +
      counts.end,
    questions: counts.endFailedRuns + counts.runLine + counts.end,
    endFailedRuns: counts.runLine + counts.end,
    runLine: counts.end,
    end: 0,
  };

  const sectionLink = (
    aboveBeads: number,
    belowBeads: number,
    belowRows: number,
    present: boolean,
  ): ReplySpineLink => {
    const connectAbove = extAbove || aboveBeads > 0;
    const connectBelow = extBelow || belowBeads > 0;
    return {
      first: !connectAbove,
      last: !connectBelow,
      connectAbove,
      connectBelow,
      tailMessageGap: present && extBelow && belowRows === 0,
    };
  };

  const listLinks = (
    count: number,
    aboveBeads: number,
    belowBeads: number,
    belowRows: number,
  ): ReplySpineLink[] =>
    Array.from({ length: count }, (_, index) =>
      sectionLink(
        aboveBeads + index,
        belowBeads + (count - 1 - index),
        belowRows + (count - 1 - index),
        true,
      ));

  const runLineBase = sectionLink(
    beadsBefore.runLine,
    beadsAfter.runLine,
    rowsAfter.runLine,
    counts.runLine > 0,
  );

  return {
    before: sectionLink(
      beadsBefore.before,
      beadsAfter.before,
      rowsAfter.before,
      counts.before > 0,
    ),
    reply: sectionLink(
      beadsBefore.reply,
      beadsAfter.reply,
      rowsAfter.reply,
      counts.reply > 0,
    ),
    after: sectionLink(
      beadsBefore.after,
      beadsAfter.after,
      rowsAfter.after,
      counts.after > 0,
    ),
    questions: listLinks(
      counts.questions,
      beadsBefore.questions,
      beadsAfter.questions,
      rowsAfter.questions,
    ),
    endFailedRuns: listLinks(
      counts.endFailedRuns,
      beadsBefore.endFailedRuns,
      beadsAfter.endFailedRuns,
      rowsAfter.endFailedRuns,
    ),
    runLine: {
      ...runLineBase,
      rail: counts.runLine > 0 && runLineBase.connectAbove &&
        runLineBase.connectBelow,
    },
    end: sectionLink(
      beadsBefore.end,
      beadsAfter.end,
      rowsAfter.end,
      counts.end > 0,
    ),
    hasAnyRow: totalRows > 0,
  };
}

export interface QuestionSliceSpine {
  isTailRun: boolean;
  connectAbove: boolean;
  connectBelow: boolean;
}

/** Compute tail ownership and inter-slice spine continuity for one slice of a
 * question-split assistant turn. Only the final slice inherits the parent
 * reply's `isTailRun`; adjacent slices link seamlessly along the spine. */
export function questionSliceSpine(input: {
  index: number;
  count: number;
  parentIsTailRun?: boolean;
  connectAbove?: boolean;
  connectBelow?: boolean;
}): QuestionSliceSpine {
  const isLastSlice = input.index === input.count - 1;
  const isFirstSlice = input.index === 0;
  return {
    isTailRun: isLastSlice && input.parentIsTailRun !== false,
    connectAbove: isFirstSlice ? !!input.connectAbove : true,
    connectBelow: isLastSlice ? !!input.connectBelow : true,
  };
}

/** Project one assistant reply's chronological Variant C spine stops from its
 * segments and prepared WorkRuns (single source of truth). */
export function projectReplyTurnPath(input: {
  ownerID: string;
  segments: readonly TranscriptReply["segments"][number][];
  replySegments?: readonly TranscriptReply["segments"][number][];
  runs?: readonly WorkRun[];
  runStatus?: RunStatus;
  isTailRun?: boolean;
  showWorkStrip?: boolean;
  workSummary?: string;
  workActionText?: string;
  replyPreview?: string;
  replyStartedAt?: number;
  replyDurationMs?: number;
}): ReplyTurnPath {
  const { ordinals, partsByID, messageIDs, partTimes, firstProse } =
    partOrdinals(
      input.segments,
    );
  const before: TurnPathStop[] = [];
  const after: TurnPathStop[] = [];
  const stopping = new Set(
    selectExecutionStoppingFailures(input.runs ?? [], {
      runStatus: input.runStatus,
      segments: input.replySegments ?? input.segments,
    }).map((run) => run.key),
  );
  for (const run of input.runs ?? []) {
    if (run.lane === "thinking" || stopping.has(run.key)) continue;
    const projected = projectExternalRunStops(
      input.ownerID,
      run,
      partsByID,
      messageIDs,
      partTimes,
    ) ??
      [turnPathRunStop(input.ownerID, run, partsByID, messageIDs, partTimes)];
    const stops = run.failed
      ? projected.map((stop): TurnPathStop => ({
        ...stop,
        kind: "error",
        executionState: "completed",
        detail: run.failureReason ?? stop.detail,
        preview: run.failureReason
          ? `${stop.label} - ${run.failureReason}`
          : stop.preview,
      }))
      : projected;
    if (runPosition(run, ordinals) < firstProse) before.push(...stops);
    else after.push(...stops);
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
  const end = projectReplyEndStop({
    ownerID: input.ownerID,
    isTailRun: input.isTailRun,
    showWorkStrip: input.showWorkStrip,
    workSummary: input.workSummary,
    workActionText: input.workActionText,
    startedAt: input.replyStartedAt,
    durationMs: input.replyDurationMs,
  });
  return {
    before: coalesceTurnPathStops(before),
    reply,
    after: coalesceTurnPathStops(after),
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
    const parsed = tryParseJson(trimmed);
    if (Array.isArray(parsed)) {
      collectStringList(parsed, into);
      return;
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
    const parsed = objectRecord(tryParseJson(trimmed));
    if (parsed) return parsed;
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

function milestoneStop(
  id: string,
  activity: Activity,
  created: number,
  fallbackDetail?: string,
): TurnPathStop {
  const entity = activity.entity?.label?.trim();
  const title = entity
    ? `${entity} ${activity.title.trim()}`
    : activity.title.trim();
  const detail = activity.detail?.trim() || fallbackDetail?.trim() || title;
  const label = title.includes(detail) ? title : `${title} - ${detail}`;
  return {
    id,
    kind: "finish",
    label,
    preview: label,
    detail,
    childSessionID: activity.child?.sessionID ?? activity.entity?.sessionID,
    ...timingFields(created),
  };
}

/** Whether an interval group represents user-sent outgoing activity, which
 * renders right-aligned and never joins the assistant's left turn-path spine. */
export function isOutgoingActivityGroup(
  group: Pick<ActivityGroup, "direction" | "members">,
  replies?: Readonly<Record<string, TranscriptReply>>,
): boolean {
  if (group.direction === "outgoing") return true;
  if (!replies || !group.members.length) return false;
  return group.members.every((id) => {
    const parts = replies[id]?.message.parts;
    return !!parts?.length &&
      parts.every((part) =>
        part.kind === "external" && part.activity?.direction === "outgoing"
      );
  });
}

/** Preserve group-supplied detail for a standalone completion milestone. */
export function projectMilestoneStop(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
): TurnPathStop | undefined {
  if (
    !group.interval || group.silent || group.breakouts?.length ||
    isOutgoingActivityGroup(group, replies)
  ) {
    return undefined;
  }
  const visible = group.members.filter((id) => {
    const part = replies[id]?.message.parts[0];
    return !part || workLogBookkeeping(part) !== "completion";
  });
  if (visible.length !== 1) return undefined;
  const reply = replies[visible[0]];
  const activity = singleExternalPart(reply)?.activity;
  const kind = activity?.summary?.kind;
  if (
    !activity || activity.tone === "error" ||
    (kind !== "subagent" && kind !== "shell")
  ) return undefined;
  return milestoneStop(
    group.key,
    activity,
    reply.message.time.created,
    group.detail,
  );
}

function contextPermissionEntry(
  reply: TranscriptReply,
): PermissionStopEntry | undefined {
  for (const part of reply.message.parts) {
    if (
      part.kind !== "external" || part.activity?.summary?.kind !== "permission"
    ) {
      continue;
    }
    return {
      activity: part.activity,
      source: part.source ?? reply.message.source,
      created: reply.message.time.created,
    };
  }
}

function permissionEntriesFromRecords(
  records: readonly TurnPathRecord[] | undefined,
  fallbackSource?: NativeSource,
): PermissionStopEntry[] {
  const entries: PermissionStopEntry[] = [];
  for (const item of records ?? []) {
    if (
      item.part.kind !== "external" ||
      item.part.activity?.summary?.kind !== "permission"
    ) {
      continue;
    }
    entries.push({
      activity: item.part.activity,
      source: item.part.source ?? fallbackSource,
      created: item.time,
    });
  }
  return entries;
}

/** Shared context-record stop projection used by both standalone intervals and
 * absorbed in-turn context parts so every record preserves full `records` and
 * `NativeSource` parity. */
function projectContextPartsStop(input: {
  id: string;
  stopID: string;
  parts: readonly Part[];
  created?: number;
  pending?: boolean;
  source?: NativeSource;
}): TurnPathStop {
  const { id, stopID, parts, created, pending, source } = input;
  const external = parts.filter((part) => part.kind === "external");
  const part = external.find((part) => part.failure) ??
    external.find((part) => part.activity) ?? external[0];
  const activity = part?.activity;
  const kind = activity?.summary?.kind;
  const timing = timingFields(created);
  const recordTime = created ?? 0;
  const records = parts.map((part) => ({
    messageID: id,
    time: recordTime,
    part,
  }));
  if (kind === "permission" && !part?.failure && activity) {
    const label = metaList([
      activity.title.trim() || "Permission",
      activity.detail?.trim(),
    ]);
    const decision = permissionStopKind(activity);
    const effectiveKind = decision === "permission-allowed" && pending
      ? "permission-pending"
      : decision;
    const detail = permissionStopDetail([{
      activity,
      source: part?.source ?? source,
      created,
    }]);
    return {
      id: stopID,
      kind: effectiveKind,
      label,
      preview: detail !== label ? `${label} - ${detail}` : label,
      detail,
      records,
      executionState: effectiveKind === "permission-pending"
        ? "live"
        : effectiveKind === "permission-rejected"
        ? "failed"
        : "completed",
      occurrenceCount: Math.max(1, records.length),
      ...timing,
    };
  }
  const error = !!(part?.failure || activity?.tone === "error" ||
    kind === "subagent-failure" || kind === "error");
  const active = pending || activity?.state?.facts.active ||
    activity?.state && activity.state.facts.terminal !== true;
  if (
    !error && !active && activity && !activityWorkKind(activity) &&
    (kind === "subagent" || kind === "shell" ||
      activity.category === "delegation" && !!activity.child)
  ) {
    return {
      ...milestoneStop(stopID, activity, recordTime),
      records,
      executionState: "completed",
      occurrenceCount: Math.max(1, records.length),
    };
  }
  if (!error && activity && kind === "skill") {
    const name = activity.parameters?.find(({ key }) => key === "name")
      ?.value.trim() ||
      activity.title.replace(/^Skill\s+/i, "").trim() || "skill";
    const skill: TurnPathSkill = {
      name,
      text: part?.source?.payload || blocksText(activity.body ?? []),
      status: active ? "pending" : "completed",
    };
    return {
      id: stopID,
      kind: "skill",
      label: name,
      preview: `Load skill ${name}`,
      skill,
      records,
      executionState: active ? "live" : "completed",
      occurrenceCount: 1,
      ...timing,
    };
  }
  const childSessionID = activity?.child?.sessionID ??
    activity?.entity?.sessionID;
  const first = parts[0];
  const title = activity?.title.trim() || activity?.kindLabel.trim() ||
    (first?.kind === "unknown" ? first.label : part?.name) || "Context";
  const detail = part?.failure?.facts?.reason?.trim() ||
    activity?.detail?.trim() ||
    (first?.kind === "text" ? blocksText(first.blocks).trim() : undefined);
  const firstLine = (detail || blocksText(activity?.body ?? []))
    .split(/\r?\n/).find((line) => line.trim())?.trim();
  const label = metaList([
    activity?.entity?.label ? `${activity.entity.label} ${title}` : title,
    firstLine !== title ? firstLine : undefined,
  ]);
  return {
    id: stopID,
    kind: error
      ? "error"
      : activityWorkKind(activity) === "shell"
      ? "tool-shell"
      : "event",
    label,
    preview: label,
    detail,
    records,
    childSessionID,
    executionState: error ? "failed" : active ? "live" : "completed",
    occurrenceCount: Math.max(1, records.length),
    ...timing,
  };
}

/** Project one admitted context member; unknown native content is still a stop. */
export function projectContextRecordStop(
  id: string,
  reply: TranscriptReply,
  groupKey: string,
): TurnPathStop {
  return projectContextPartsStop({
    id,
    stopID: `${groupKey}:${id}`,
    parts: reply.message.parts,
    created: reply.message.time.created,
    pending: reply.pending,
    source: reply.message.source,
  });
}

/** Coalesce adjacent matching stops (skills, events, permissions) while
 * preserving every underlying `records` entry and timing span. */
export function coalesceTurnPathStops(
  stops: readonly TurnPathStop[],
): TurnPathStop[] {
  const result: TurnPathStop[] = [];
  for (let start = 0; start < stops.length;) {
    const first = stops[start];
    let end = start + 1;
    while (end < stops.length && sameIntervalStop(first, stops[end])) end++;
    if (end === start + 1) {
      result.push(first);
    } else {
      const run = stops.slice(start, end);
      if (first.kind === "skill") {
        result.push(...coalesceSkillStops(run));
      } else {
        const records = run.flatMap((stop) => stop.records ?? []);
        const count = run.reduce(
          (sum, stop) =>
            sum + (stop.occurrenceCount ?? stop.records?.length ?? 1),
          0,
        );
        const executionState = aggregateExecutionState(run);
        const label = `${first.label} (${count})`;
        if (first.kind === "event") {
          const detail = [
            ...new Set(run.map((stop) => stop.detail).filter(Boolean)),
          ].join("\n\n");
          result.push({
            ...first,
            label,
            preview: label,
            detail,
            records,
            executionState,
            occurrenceCount: count,
          });
        } else {
          const entries = permissionEntriesFromRecords(records);
          const detail = permissionStopDetail(entries);
          result.push({
            ...first,
            label,
            preview: detail !== label ? `${label} - ${detail}` : label,
            detail,
            records,
            executionState,
            occurrenceCount: count,
            ...permissionRunTiming(entries),
          });
        }
      }
    }
    start = end;
  }
  return result;
}

function sameIntervalStop(previous: TurnPathStop, next: TurnPathStop): boolean {
  if (previous.kind !== next.kind || previous.completion !== next.completion) {
    return false;
  }
  return next.kind === "skill" ||
    ((next.kind === "event" || next.kind.startsWith("permission-")) &&
      previous.label === next.label &&
      intervalRecordCategory(previous) === intervalRecordCategory(next));
}

export function intervalRecordCategory(
  stop: TurnPathStop,
): "stepMarkers" | "snapshots" | undefined {
  const part = stop.records?.[0]?.part;
  const activity = part?.kind === "external" ? part.activity : undefined;
  return passiveRecord(activity) &&
      (activity.category === "stepMarkers" || activity.category === "snapshots")
    ? activity.category
    : undefined;
}

/** Clarify only spine-only success; native record and Work log text stay intact. */
export function standaloneExecutionStopLabel(stop: TurnPathStop): string {
  return stop.completion &&
      stop.records?.some(({ part }) =>
        part.kind === "external" && part.activity?.summary?.kind === "execution"
      )
    ? "Run completed (no reply)"
    : stop.label;
}

/** Project all visible interval members in source order, including breakouts. */
export function projectIntervalStops(
  group: ActivityGroup,
  replies: Readonly<Record<string, TranscriptReply>>,
  onMember?: (key: string, stopID: string) => void,
): TurnPathStop[] {
  if (
    !group.interval || group.silent || isOutgoingActivityGroup(group, replies)
  ) return [];
  const runs: { members: string[]; stops: TurnPathStop[] }[] = [];
  for (const id of group.members) {
    const reply = replies[id];
    if (!reply) continue;
    const part = reply.message.parts[0];
    let stop = {
      ...projectContextRecordStop(id, reply, group.key),
      completion: !!part && workLogBookkeeping(part) === "completion",
    };
    if (!group.completionOf) {
      const label = standaloneExecutionStopLabel(stop);
      if (label !== stop.label) stop = { ...stop, label, preview: label };
    }
    const previous = runs.at(-1);
    if (previous && sameIntervalStop(previous.stops[0], stop)) {
      previous.members.push(id);
      previous.stops.push(stop);
    } else {
      runs.push({ members: [id], stops: [stop] });
    }
  }
  return runs.map(({ members, stops }) => {
    const first = stops[0];
    const id = runs.length === 1 ? group.key : first.id;
    const identity = { id, memberIDs: members };
    for (const member of members) onMember?.(member, id);
    if (first.kind === "skill") {
      return { ...coalesceSkillStops(stops)[0], ...identity };
    }
    if (stops.length === 1) {
      const milestone = group.detail && first.kind === "finish"
        ? projectMilestoneStop(group, replies)
        : undefined;
      return { ...first, ...milestone, ...identity };
    }
    const label = `${first.label} (${stops.length})`;
    const records = stops.flatMap((stop) => stop.records ?? []);
    const executionState = aggregateExecutionState(stops);
    const occurrenceCount = stops.reduce(
      (sum, stop) => sum + (stop.occurrenceCount ?? stop.records?.length ?? 1),
      0,
    );
    if (first.kind === "event") {
      const detail = [
        ...new Set(stops.map((stop) => stop.detail).filter(Boolean)),
      ]
        .join("\n\n");
      return {
        ...first,
        ...identity,
        label,
        preview: label,
        detail,
        records,
        executionState,
        occurrenceCount,
      };
    }
    const entries = members.map((member) =>
      contextPermissionEntry(replies[member])
    )
      .filter((entry) => entry !== undefined);
    const detail = permissionStopDetail(entries);
    return {
      ...first,
      ...identity,
      label,
      preview: detail !== label ? `${label} - ${detail}` : label,
      detail,
      records,
      executionState,
      occurrenceCount,
      ...permissionRunTiming(entries),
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
    if (isOutgoingActivityGroup(input.group, input.replies)) return false;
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
