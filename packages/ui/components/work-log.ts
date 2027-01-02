// SPDX-License-Identifier: LGPL-3.0-only
import type { Part, PublicFailure } from "@otk/protocol";
import { type Activity, isAssistantTerminal } from "@otk/protocol";
import { agentSwatch } from "../theme/agent-color.ts";
import {
  countLabel,
  elapsed,
  isRunAttemptRecord,
  metaList,
  passiveRecord,
  segmentDuration,
  type TimeText,
  type TranscriptReply,
  UNKNOWN_TIME,
  workLogBookkeeping,
  workRecordedActivity,
} from "@otk/client";

import type {
  PartPresentation,
  ToolPresentation,
  WorkRunFacts,
  WorkTime,
} from "../registries/renderers.ts";
export interface PreparedWorkTool {
  call: import("@otk/protocol").ToolCall;
  preview: ToolPresentation;
  waiting: boolean;
}
interface WorkRowFacts {
  records: Part[];
  thoughts: Part[];
  source?: string;
  waiting: boolean;
  tool?: ToolPresentation;
  changes?: ToolPresentation["changes"];
  paint: { "is-failed": boolean; "is-running": boolean };
  preview: { text: string; mono: boolean; summary?: string };
}
interface WorkRowTime {
  duration?: TimeText;
  extent?: {
    x: number;
    width: number;
    thinking?: { x: number; width: number };
  };
}
export interface WorkRun {
  key: string;
  lane: "thinking" | "action" | "delegation";
  label: string;
  partIDs: string[];
  start?: number;
  end?: number;
  thinkingMs?: number;
  thinkingIDs?: string[];
  live: boolean;
  failed: boolean;
  failure?: PublicFailure;
  failureReason?: string;
  repeatedFailure?: {
    summary: string;
    /** The count is kept visible even when the summary is truncated. */
    readonly multiplier: string;
    readonly caption: string;
    occurrences: WorkFailureOccurrence[];
  };
  child?: string;
  agent?: string;
}
interface WorkFailureOccurrence {
  key: string;
  label: string;
  failureReason: string;
}
export interface WorkSegment {
  key?: string;
  run: string;
  lane: WorkRun["lane"];
  failed: boolean;
  live: boolean;
  weightMs: number;
  title: string;
  agent?: string;
  swatch?: string;
  paint: { "is-live": boolean; "is-failed": boolean };
}

/** Stable segment identity across workRuns() rebuilds, even when thinking
 * segments point at the same target action run. */
export function workSegmentKey(
  segment: Pick<WorkSegment, "key" | "run">,
): string {
  return segment.key ?? segment.run;
}
export interface WorkRuns {
  runs: WorkRun[];
  segments: WorkSegment[];
  actions: number;
  failed: WorkRun[];
  live?: WorkRun;
  bookkeeping: Part[];
  attempts: WorkAttempt[];
  attempt(id: string): WorkAttempt | undefined;
  showStrip: boolean;
  selectable: boolean;
  trailingThoughts: string[];
  trailingRecords: Part[];
  summary: string;
  actionText: string;
  failedText?: string;
  retainTime(): (() => void) | undefined;
  liveElapsed(): TimeText | undefined;
  rowTime(id: string): WorkRowTime | undefined;
  row(id: string): WorkRowFacts | undefined;
  virtualKeys: string[];
  runAt(key: string): WorkRun | undefined;
  sourceOf(id: string): string | undefined;
  failureOf(id: string): PublicFailure | undefined;
  toolOf(part: Part): PreparedWorkTool | undefined;
  copyable(): boolean;
  recordedActivity(part: Part): Activity | undefined;
  runOf(partID: string): string | undefined;
}
interface WorkAttempt {
  messageID: string;
  part: Extract<Part, { kind: "external" }> & { activity: Activity };
  label: string;
  cause: string;
}
export const WORK_STRIP_MAX_SEGMENTS = 60;

export const workRunKey = (key: string) => `run:${key}`;

interface RunInput {
  parts: readonly Part[];
  presentation: (part: Part) => PartPresentation;
  terminal: boolean;
  turnLive?: boolean;
  segments?: TranscriptReply["segments"];
  retryEvidence?: TranscriptReply["retryEvidence"];
  runStatus?: TranscriptReply["runStatus"];
  panelPresentation?: (part: Part) => PartPresentation;
  prepareTool?: (part: Part) => PreparedWorkTool | undefined;
}
interface ModelInput {
  reply: (key: string) => TranscriptReply | undefined;
  replyKeys: () => readonly string[];
  /** The transcript publication revision changes for a new or revised reply. */
  replyRevision?: () => number;
  turnLive?: (key: string) => boolean;
  presentation: (part: Part) => PartPresentation;
  /** Change when preferences that affect the part presentation change. */
  presentationRevision?: () => unknown;
  clock: import("./live-clock.ts").LiveClock;
  panelPresentation?: RunInput["panelPresentation"];
  prepareTool?: RunInput["prepareTool"];
}

export function workRuns(
  { now, ...input }: RunInput & { now: number },
): WorkRuns {
  return deriveWorkRuns(input, () => now);
}

/** Project one question-turn slice's work inputs directly from its segments. */
export function projectSliceWorkInput(
  reply: Pick<TranscriptReply, "message" | "retryEvidence" | "runStatus">,
  segments: TranscriptReply["segments"],
): Pick<
  RunInput,
  "parts" | "segments" | "terminal" | "retryEvidence" | "runStatus"
> {
  const messageIDs = new Set(segments.map((segment) => segment.messageID));
  return {
    parts: segments.flatMap((segment) => segment.parts),
    segments,
    terminal: isAssistantTerminal(reply.message),
    retryEvidence: reply.retryEvidence?.filter((item) =>
      messageIDs.has(item.messageID)
    ),
    runStatus: reply.runStatus,
  };
}

/** Share one projection per reply revision; only the live segment reads the clock. */
export function createWorkModel(
  input: ModelInput,
): {
  runs(key: string): WorkRuns | undefined;
  sliceRuns(
    key: string,
    segments: TranscriptReply["segments"],
    isTailSlice?: boolean,
  ): WorkRuns | undefined;
  turns(): string[];
} {
  const cache = new WeakMap<
    TranscriptReply,
    { revision: number; presentation: unknown; live: boolean; value: WorkRuns }
  >();
  const sliceCache = new WeakMap<
    TranscriptReply["segments"],
    { revision: number; presentation: unknown; live: boolean; value: WorkRuns }
  >();
  const runs = (key: string) => {
    const reply = input.reply(key);
    if (
      !reply || (reply.message.role !== "assistant" &&
        reply.runStatus?.state !== "failed")
    ) return;
    const presentation = input.presentationRevision?.();
    const live = input.turnLive?.(key) ?? !isAssistantTerminal(reply.message);
    const cached = cache.get(reply);
    if (
      cached?.revision === reply.revision && cached.live === live &&
      Object.is(cached.presentation, presentation)
    ) return cached.value;
    const value = deriveWorkRuns(
      {
        parts: reply.message.parts,
        presentation: input.presentation,
        terminal: isAssistantTerminal(reply.message),
        turnLive: live,
        segments: reply.segments,
        retryEvidence: reply.retryEvidence,
        runStatus: reply.runStatus,
        panelPresentation: input.panelPresentation,
        prepareTool: input.prepareTool,
      },
      input.clock.now,
      input.clock.retain,
    );
    cache.set(reply, { revision: reply.revision, presentation, live, value });
    return value;
  };
  const sliceRuns = (
    key: string,
    segments: TranscriptReply["segments"],
    isTailSlice?: boolean,
  ) => {
    const reply = input.reply(key);
    if (
      !reply || (reply.message.role !== "assistant" &&
        reply.runStatus?.state !== "failed")
    ) return;
    const presentation = input.presentationRevision?.();
    const live = (isTailSlice ?? true) &&
      (input.turnLive?.(key) ?? !isAssistantTerminal(reply.message));
    const cached = sliceCache.get(segments);
    if (
      cached?.revision === reply.revision && cached.live === live &&
      Object.is(cached.presentation, presentation)
    ) return cached.value;
    const value = deriveWorkRuns(
      {
        ...projectSliceWorkInput(reply, segments),
        turnLive: live,
        presentation: input.presentation,
        panelPresentation: input.panelPresentation,
        prepareTool: input.prepareTool,
      },
      input.clock.now,
      input.clock.retain,
    );
    sliceCache.set(segments, {
      revision: reply.revision,
      presentation,
      live,
      value,
    });
    return value;
  };
  let turnList:
    | { revision: number; presentation: unknown; keys: string[] }
    | undefined;
  return {
    runs,
    sliceRuns,
    turns() {
      const revision = input.replyRevision?.();
      const presentation = input.presentationRevision?.();
      if (
        revision !== undefined && turnList?.revision === revision &&
        Object.is(turnList.presentation, presentation)
      ) return turnList.keys;
      const keys = input.replyKeys().filter((key) => runs(key)?.selectable);
      if (revision !== undefined) turnList = { revision, presentation, keys };
      return keys;
    },
  };
}

interface WorkRecord {
  id: string;
  time: WorkTime;
  facts: WorkRunFacts;
  failed: boolean;
  failure?: PublicFailure;
  position: number;
}

/** The native scheduled observation retains the action and Source. A newer
 * assistant snapshot can repeat it; that does not create another attempt. */
export function workAttempts(
  evidence: NonNullable<RunInput["retryEvidence"]>,
  status?: RunInput["runStatus"],
): WorkAttempt[] {
  const byNumber = new Map<number, typeof evidence[number]>();
  for (const item of evidence) {
    if (!byNumber.has(item.number) || item.scheduled) {
      byNumber.set(item.number, item);
    }
  }
  const ordered = [...byNumber.values()].sort((a, b) => a.number - b.number);
  const rows = ordered.map(({ number, cause, part, messageID }) =>
    workAttempt(number, cause, part, messageID)
  );
  if (status?.state === "failed") {
    rows.push(workAttempt(
      (ordered.at(-1)?.number ?? 0) + 1,
      status.cause,
      {
        id: `run-attempt:${status.turnID}:terminal`,
        kind: "external",
        name: "run-attempt",
      },
      status.failure?.facts?.record?.messageID ?? status.turnID,
    ));
  }
  return rows;
}

function workAttempt(
  number: number,
  cause: string,
  part: Extract<Part, { kind: "external" }>,
  messageID: string,
): WorkAttempt {
  const label = `Attempt ${number}`;
  const body = part.activity?.body ?? [{
    b: "paragraph" as const,
    inline: [{ i: "text" as const, text: cause }],
  }];
  return {
    label,
    cause,
    messageID,
    part: {
      ...part,
      activity: {
        ...part.activity,
        kindLabel: "Attempt",
        title: label,
        detail: cause,
        body,
        state: undefined,
        layout: "row",
        category: "record",
        tone: "normal",
      },
    },
  };
}

function deriveWorkRuns(
  {
    parts,
    presentation,
    terminal,
    turnLive,
    segments: sources,
    retryEvidence = [],
    runStatus,
    panelPresentation,
    prepareTool,
  }: RunInput,
  now: () => number,
  retainClock?: () => () => void,
): WorkRuns {
  const bookkeeping: Part[] = [], records: WorkRecord[] = [];
  const latest = new Map<string, WorkRecord>();
  const byID = new Map<string, Part>();
  const sourceByID = new Map<string, string>();
  for (const source of sources ?? []) {
    for (const part of source.parts) sourceByID.set(part.id, source.messageID);
  }
  const attempts = workAttempts(retryEvidence, runStatus);
  const attemptsByID = new Map(
    attempts.map((attempt) => [attempt.part.id, attempt]),
  );
  for (const { part, messageID } of attempts) {
    sourceByID.set(part.id, messageID);
  }
  const recorded = new Map<string, Activity | undefined>();
  const partFacts = new Map<string, PartPresentation>();
  const panelFacts = new Map<string, PartPresentation>();
  const presentPanel = (part: Part) => {
    if (!panelPresentation) return partFacts.get(part.id)!;
    const old = panelFacts.get(part.id);
    if (old) return old;
    const next = panelPresentation(part);
    panelFacts.set(part.id, next);
    return next;
  };
  let position = 0;
  for (const part of parts) {
    const value = presentation(part);
    byID.set(part.id, part);
    partFacts.set(part.id, value);
    const kind = workLogBookkeeping(part);
    if (isRunAttemptRecord(part)) continue;
    if (kind || passiveRecord(value.activity)) {
      if (value.hidden) continue;
      bookkeeping.push(part);
      recorded.set(
        part.id,
        workRecordedActivity(
          kind,
          presentPanel(part).activity,
        ),
      );
      continue;
    }
    // Bookkeeping does not interrupt a run across native step/message boundaries.
    // All other records (even hidden ones) preserve the original adjacency.
    position++;
    if (value.hidden || !value.work) continue;
    const facts = value.run ?? { label: value.activity?.title ?? part.kind };
    const record = {
      id: part.id,
      time: value.work,
      facts,
      position,
      failure: value.failure,
      failed: !!(facts.toolError || value.failure || value.required ||
        value.activity?.tone === "error"),
    };
    records.push(record);
    if (facts.merge?.keep === "latest") latest.set(facts.merge.key, record);
  }

  const runs: WorkRun[] = [], strip: WorkRun[] = [], thinking: WorkRun[] = [];
  const runByPart = new Map<string, string>();
  let previous: WorkRecord | undefined, actions = 0;
  let live: WorkRun | undefined;
  for (const record of records) {
    const { id, time, time: { start, end }, facts, failed, failure } = record;
    const {
      lane = "action",
      label,
      merge,
      child,
      agent,
      failureReason,
      toolError,
    } = facts;
    if (merge?.keep === "latest" && latest.get(merge.key)?.id !== id) continue;
    const active = (turnLive ?? !terminal) &&
      (time.liveEligible ?? (start !== undefined && end === undefined));
    if (lane === "thinking") {
      const run: WorkRun = {
        key: id,
        lane,
        label,
        partIDs: [id],
        start,
        end,
        live: active,
        failed,
        failure,
        failureReason,
        child,
        agent,
      };
      strip.push(run);
      thinking.push(run);
      previous = undefined;
      continue;
    }
    actions++;
    let run = runs.at(-1);
    // Exact tool name, failure kind and message; call inputs, IDs and clocks
    // are occurrence facts, not identity. Never merge a failure with a successful run.
    const priorError = previous?.facts.toolError;
    const repeats = toolError && priorError && previous &&
      previous.position + 1 === record.position &&
      toolError.tool === priorError.tool &&
      toolError.kind === priorError.kind &&
      toolError.message === priorError.message;
    if (
      run && (repeats || !toolError && !priorError && merge &&
          merge.key === previous?.facts.merge?.key && merge.keep !== "latest")
    ) {
      run.partIDs.push(id);
      if (repeats) {
        const group = run.repeatedFailure ??= {
          summary: `${toolError.tool[0]?.toUpperCase() ?? ""}${
            toolError.tool.slice(1)
          } failed: ${toolError.message}`,
          get multiplier() {
            return `x${this.occurrences.length}`;
          },
          get caption() {
            return `${this.summary} ${this.multiplier}`;
          },
          occurrences: [{
            key: run.key,
            label: run.label,
            failureReason: priorError.message,
          }],
        };
        group.occurrences.push({
          key: id,
          label,
          failureReason: toolError.message,
        });
      } else if (merge) {
        run.label = `${merge.verb} ${
          countLabel(run.partIDs.length, merge.noun, merge.plural)
        }`;
      }
      run.end = run.end === undefined || end === undefined
        ? undefined
        : Math.max(run.end, end);
      run.failed ||= failed;
      run.failure ??= failure;
      run.failureReason ??= failureReason;
      run.live ||= active;
      if (lane === "delegation") run.lane = lane;
      run.child ??= child;
      run.agent ??= agent;
    } else {
      run = {
        key: id,
        lane,
        label,
        partIDs: [id],
        start,
        end,
        live: active,
        failed,
        failure,
        failureReason,
        child,
        agent,
      };
      if (thinking.length) {
        run.thinkingIDs = thinking.map((thought) => thought.key);
        run.thinkingMs = thinking.reduce(
          (sum, thought) => sum + (segmentDuration(thought) ?? 0),
          0,
        );
        for (const thought of thinking) runByPart.set(thought.key, run.key);
        thinking.length = 0;
      }
      runs.push(run);
      strip.push(run);
    }
    if (run.live) live = run;
    runByPart.set(id, run.key);
    previous = record;
  }

  const segments = strip.map((run) =>
    workSegment(
      run,
      runByPart.get(run.key) ?? runs.at(-1)?.key ?? run.key,
      now,
    )
  );
  const failed = runs.filter((run) => run.failed);
  const failures = failed.reduce(
    (count, run) => count + (run.repeatedFailure?.occurrences.length ?? 1),
    0,
  );
  const actionText = countLabel(actions, "action");
  const failedText = failures ? `, ${failures} failed` : undefined;
  const count = actionText + (failedText ?? "");
  const timing = workTiming(runs, live, now);
  const virtualRuns = new Map(runs.map((run) => [workRunKey(run.key), run]));
  const rowFacts = new Map<string, WorkRowFacts>();
  const preparedTools = new Map<string, PreparedWorkTool | undefined>();
  const toolOf = (part: Part) => {
    if (!prepareTool) return;
    if (preparedTools.has(part.id)) return preparedTools.get(part.id);
    const next = prepareTool(part);
    preparedTools.set(part.id, next);
    return next;
  };
  let copyable: boolean | undefined;
  const readRow = (id: string): WorkRowFacts | undefined => {
    const cached = rowFacts.get(id);
    if (cached) return cached;
    const run = virtualRuns.get(workRunKey(id));
    if (!run) return;
    const records = run.partIDs.map((id) => byID.get(id)!);
    const tools = (run.repeatedFailure ? records.slice(0, 1) : records).flatMap(
      (part) => {
        const value = toolOf(part);
        return value ? [value] : [];
      },
    );
    const tool = tools.length === 1 ? tools[0].preview : undefined;
    const command = tool?.copy?.command;
    const preview = tools.length
      ? command ??
        tools.map(({ preview }) => preview.target).filter(Boolean).join(", ")
      : metaList(records.flatMap((part) => {
        const activity = presentPanel(part).activity;
        return [activity?.state?.label, activity?.detail].filter(Boolean);
      }));
    const value: WorkRowFacts = {
      records,
      thoughts: (run.thinkingIDs ?? []).map((id) => byID.get(id)!),
      source: sourceByID.get(id),
      waiting: tools.some(({ waiting }) => waiting),
      tool: tools[0]?.preview,
      changes: tool?.changes,
      paint: { "is-failed": run.failed, "is-running": run.live },
      preview: { text: preview, mono: !!command, summary: tool?.summary },
    };
    rowFacts.set(id, value);
    return value;
  };
  const labels = runs.map((run) =>
    run.repeatedFailure?.caption ?? run.label + (run.failed ? " (failed)" : "")
  );
  return {
    runs,
    segments: compactSegments(segments),
    actions,
    failed,
    live,
    bookkeeping,
    attempts,
    attempt: (id) => attemptsByID.get(id),
    showStrip: segments.length > 0 ||
      retryEvidence.length > 0 && runStatus?.state === "done",
    selectable: segments.length > 0 || attempts.length > 0,
    trailingThoughts: thinking.map((thought) => thought.key),
    trailingRecords: thinking.map((thought) => byID.get(thought.key)!),
    summary: !segments.length && attempts.length
      ? "Work log: Run attempts"
      : `Work log: ${count}${labels.length ? `. ${labels.join("; ")}` : ""}`,
    actionText,
    failedText,
    retainTime: () => live ? retainClock?.() : undefined,
    ...timing,
    row: readRow,
    runAt: (key) => virtualRuns.get(key),
    virtualKeys: [
      ...(attempts.length ? ["run-attempts"] : []),
      ...virtualRuns.keys(),
      ...(thinking.length ? ["thoughts"] : []),
      ...(bookkeeping.length ? ["bookkeeping"] : []),
    ],
    sourceOf: (id) => sourceByID.get(id),
    toolOf,
    failureOf(id) {
      const part = byID.get(id);
      return part && presentPanel(part).failure;
    },
    copyable: () =>
      copyable ??= parts.some((part) => {
        const value = presentPanel(part);
        return value.copyable ?? !!value.text;
      }),
    recordedActivity: (part) => recorded.get(part.id),
    runOf: (id) => runByPart.get(id),
  };
}

/** Clock projection is independent of reply identity, admission and selection. */
function workTiming(
  runs: readonly WorkRun[],
  live: WorkRun | undefined,
  now: () => number,
) {
  const byID = new Map(runs.map((run) => [run.key, run]));
  let start = Infinity, knownEnd = -Infinity;
  for (const run of runs) {
    if (run.start !== undefined) {
      start = Math.min(start, run.start - (run.thinkingMs ?? 0));
    }
    if (run.end !== undefined) knownEnd = Math.max(knownEnd, run.end);
  }
  return {
    liveElapsed: () =>
      live
        ? elapsed(segmentDuration({ start: live.start, end: now() }) ?? 0)
        : undefined,
    rowTime(id: string): WorkRowTime | undefined {
      const run = byID.get(id);
      if (!run) return;
      const at = live ? now() : undefined;
      const end = at === undefined ? knownEnd : Math.max(knownEnd, at);
      const finish = run.live ? at : run.end;
      const duration = segmentDuration({ start: run.start, end: finish });
      if (run.start === undefined || finish === undefined || !(start < end)) {
        return {
          duration: duration === undefined ? undefined : elapsed(duration),
        };
      }
      const position = (time: number) => (100 * (time - start)) / (end - start);
      const x = position(run.start);
      const before = position(run.start - (run.thinkingMs ?? 0));
      return {
        duration: duration === undefined ? undefined : elapsed(duration),
        extent: {
          x,
          width: Math.max(0, position(finish) - x),
          thinking: run.thinkingMs
            ? { x: before, width: x - before }
            : undefined,
        },
      };
    },
  };
}

function workSegment(
  run: WorkRun,
  target: string,
  now: () => number,
): WorkSegment {
  const { key, lane, failed, live, label, start, end, agent } = run;
  const value = {
    key,
    run: target,
    lane,
    failed,
    live,
    agent,
    swatch: agentSwatch(agent),
    paint: { "is-live": live, "is-failed": failed },
  };
  const title = (weight: number | undefined) =>
    `${label}, ${weight === undefined ? UNKNOWN_TIME : elapsed(weight).text}`;
  if (live) {
    const duration = () => segmentDuration({ start, end: now() });
    return {
      ...value,
      get weightMs() {
        return duration() ?? 0;
      },
      get title() {
        return title(duration());
      },
    };
  }
  const duration = segmentDuration({ start, end });
  return { ...value, weightMs: duration ?? 0, title: title(duration) };
}

function compactSegments(segments: WorkSegment[]): WorkSegment[] {
  const eligible = (a: WorkSegment, b: WorkSegment) =>
    !a.failed && !a.live && !b.failed && !b.live;
  const join = (index: number) => {
    const [a, b] = segments.slice(index, index + 2);
    // A mixed pair points to its action, not to a separate thinking row.
    const target = a.lane === "thinking" && b.lane === "action" ? b : a;
    segments.splice(index, 2, { ...target, weightMs: a.weightMs + b.weightMs });
  };
  for (
    let index = 0;
    segments.length > WORK_STRIP_MAX_SEGMENTS && index + 1 < segments.length;
  ) {
    const [a, b] = [segments[index], segments[index + 1]];
    if (eligible(a, b) && a.lane === b.lane && a.agent === b.agent) join(index);
    else index++;
  }
  while (segments.length > WORK_STRIP_MAX_SEGMENTS) {
    let shortest = Infinity, pair: number | undefined;
    for (let index = 0; index + 1 < segments.length; index++) {
      const [a, b] = [segments[index], segments[index + 1]];
      if (
        !eligible(a, b) || a.lane === "delegation" || b.lane === "delegation"
      ) continue;
      const weight = a.weightMs + b.weightMs;
      if (weight < shortest) {
        shortest = weight;
        pair = index;
      }
    }
    // A strip consisting only of protected or otherwise non-mergeable pairs must keep those facts.
    if (pair === undefined) break;
    join(pair);
  }
  return segments;
}
