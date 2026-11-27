// SPDX-License-Identifier: LGPL-3.0-only
import type { Part, PublicFailure } from "@otk/protocol";
import { isAssistantTerminal } from "@otk/protocol";
import {
  countLabel,
  elapsed,
  foldRecords,
  type TranscriptReply,
  UNKNOWN_TIME,
  workLogBookkeeping,
} from "@otk/client";

import type {
  PartPresentation,
  WorkRunFacts,
  WorkTime,
} from "../registries/renderers.ts";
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
  child?: string;
  agent?: string;
}
export interface WorkSegment {
  run: string;
  lane: WorkRun["lane"];
  failed: boolean;
  live: boolean;
  weightMs: number;
  title: string;
  agent?: string;
}
export interface WorkRuns {
  runs: WorkRun[];
  segments: WorkSegment[];
  actions: number;
  failed: WorkRun[];
  live?: WorkRun;
  bookkeeping: Part[];
  trailingThoughts: string[];
  summary: string;
  runOf(partID: string): string | undefined;
}
export const WORK_STRIP_MAX_SEGMENTS = 60;

interface RunInput {
  parts: readonly Part[];
  presentation: (part: Part) => PartPresentation;
  terminal: boolean;
}
interface ModelInput {
  reply: (key: string) => TranscriptReply | undefined;
  replyKeys: () => readonly string[];
  presentation: (part: Part) => PartPresentation;
  /** Change when preferences that affect the part presentation change. */
  presentationRevision?: () => unknown;
  now: () => number;
}

export function workRuns(
  { now, ...input }: RunInput & { now: number },
): WorkRuns {
  return deriveWorkRuns(input, () => now);
}

/** Share one projection per reply revision; only the live segment reads the clock. */
export function createWorkModel(
  input: ModelInput,
): { runs(key: string): WorkRuns | undefined; turns(): string[] } {
  const cache = new WeakMap<
    TranscriptReply,
    { revision: number; presentation: unknown; value: WorkRuns }
  >();
  const runs = (key: string) => {
    const reply = input.reply(key);
    if (reply?.message.role !== "assistant") return;
    const presentation = input.presentationRevision?.();
    const cached = cache.get(reply);
    if (
      cached?.revision === reply.revision &&
      Object.is(cached.presentation, presentation)
    ) return cached.value;
    const value = deriveWorkRuns({
      parts: reply.message.parts,
      presentation: input.presentation,
      terminal: isAssistantTerminal(reply.message),
    }, input.now);
    cache.set(reply, { revision: reply.revision, presentation, value });
    return value;
  };
  return {
    runs,
    turns: () =>
      input.replyKeys().filter((key) => !!runs(key)?.segments.length),
  };
}

interface WorkRecord {
  id: string;
  time: WorkTime;
  facts: WorkRunFacts;
  failed: boolean;
  failure?: PublicFailure;
}

function deriveWorkRuns(
  { parts, presentation, terminal }: RunInput,
  now: () => number,
): WorkRuns {
  const bookkeeping: Part[] = [], records: WorkRecord[] = [];
  const latest = new Map<string, WorkRecord>();
  for (const part of parts) {
    const value = presentation(part);
    if (value.hidden) continue;
    if (
      workLogBookkeeping(part) ||
      (value.activity?.fold &&
        foldRecords([part], () => value.activity, () => false).visible
            .length === 0)
    ) {
      bookkeeping.push(part);
      continue;
    }
    if (!value.work) continue;
    const facts = value.run ?? { label: value.activity?.title ?? part.kind };
    const record = {
      id: part.id,
      time: value.work,
      facts,
      failure: value.failure,
      failed:
        !!(value.failure || value.required || value.activity?.tone === "error"),
    };
    records.push(record);
    if (facts.merge?.keep === "latest") latest.set(facts.merge.key, record);
  }

  const runs: WorkRun[] = [], strip: WorkRun[] = [], thinking: WorkRun[] = [];
  const runByPart = new Map<string, string>();
  let previousMerge: string | undefined, actions = 0, live: WorkRun | undefined;
  for (const { id, time: { start, end }, facts, failed, failure } of records) {
    const { lane = "action", label, merge, child, agent, failureReason } =
      facts;
    if (merge?.keep === "latest" && latest.get(merge.key)?.id !== id) continue;
    const active = !terminal && start !== undefined && end === undefined;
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
      previousMerge = undefined;
      continue;
    }
    actions++;
    let run = runs.at(-1);
    if (
      run && merge && merge.key === previousMerge && merge.keep !== "latest"
    ) {
      run.partIDs.push(id);
      run.label = `${merge.verb} ${
        countLabel(run.partIDs.length, merge.noun, merge.plural)
      }`;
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
          (sum, thought) => sum + (workDuration(thought) ?? 0),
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
    previousMerge = merge?.key;
  }

  const segments = strip.map((run) =>
    workSegment(
      run,
      runByPart.get(run.key) ?? runs.at(-1)?.key ?? run.key,
      now,
    )
  );
  const failed = runs.filter((run) => run.failed);
  const count = countLabel(actions, "action") +
    (failed.length ? `, ${failed.length} failed` : "");
  const labels = runs.map((run) => run.label + (run.failed ? " (failed)" : ""));
  return {
    runs,
    segments: compactSegments(segments),
    actions,
    failed,
    live,
    bookkeeping,
    trailingThoughts: thinking.map((thought) => thought.key),
    summary: `Work log: ${count}${
      labels.length ? `. ${labels.join("; ")}` : ""
    }`,
    runOf: (id) => runByPart.get(id),
  };
}

function workDuration({ start, end }: WorkTime): number | undefined {
  if (start !== undefined && end !== undefined) return Math.max(0, end - start);
}

function workSegment(
  run: WorkRun,
  target: string,
  now: () => number,
): WorkSegment {
  const { lane, failed, live, label, start, end, agent } = run;
  const value = { run: target, lane, failed, live, agent };
  const title = (weight: number | undefined) =>
    `${label}, ${weight === undefined ? UNKNOWN_TIME : elapsed(weight).text}`;
  if (live) {
    const duration = () => workDuration({ start, end: now() });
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
  const duration = workDuration({ start, end });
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
