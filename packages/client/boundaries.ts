// SPDX-License-Identifier: LGPL-3.0-only
import type { Activity, Block, Message, Part, PartKinds } from "@otk/protocol";
import { elapsed, type TimeText } from "./format.ts";

/** A clock tick changes elapsed text without rebuilding boundary membership. */
export function boundaryElapsed(since: number, now: number): TimeText {
  return elapsed(now - since);
}

/** Producer-declared boundary facts, independent of the part's wording. */
export function boundaryActivity(part: Part): Activity | undefined {
  return part.kind === "external" && part.activity?.layout === "boundary"
    ? part.activity
    : undefined;
}

export function boundaryKey(part: Part): string {
  return boundaryActivity(part)?.boundary?.key ?? part.id;
}

/** A context message whose records include a producer-declared boundary. */
export function sessionBoundary(
  message: Message,
): { part: Part; key: string } | undefined {
  if (message.role !== "context") return;
  const part = message.parts.find(boundaryActivity);
  return part && { part, key: boundaryKey(part) };
}

/** The first member anchors the entry; its newest record supplies the current
 * lifecycle and summary to the single-record renderer. */
export function boundaryRepresentative(
  members: readonly string[] | undefined,
): string | undefined {
  return members?.at(-1);
}

export type BoundaryPhase = "live" | "done" | "failed" | "ended" | "notice";
export interface BoundaryView {
  key: string;
  phase: BoundaryPhase;
  current: boolean;
  compaction: boolean;
  title: string;
  detail?: string;
  tokenRange?: Activity["tokenRange"];
  time?: number;
  since?: number;
  summary?: Block[];
  part: Part;
}

type Member = Pick<Message, "id" | "parts"> & { time?: { created: number } };

function queued(activity: Activity): boolean {
  return activity.category === "compaction" &&
    activity.state?.facts.active === false &&
    activity.state.facts.terminal === false;
}

export function boundaryView(
  members: readonly Member[],
  opts: { live: boolean; current: boolean },
): BoundaryView | undefined {
  const newest = members.at(-1);
  const part = newest?.parts.find(boundaryActivity);
  const activity = part && boundaryActivity(part);
  if (part?.kind !== "external" || !activity) return;
  const compaction = activity.category === "compaction";
  // The queued intent retains its original row and placement, rather than
  // advertising a compaction lifecycle that has not started yet.
  if (queued(activity)) return;
  const phase: BoundaryPhase = opts.live && compaction
    ? "live"
    : activity.tone === "error"
    ? "failed"
    // A settled summary is declared message content by the producer. A
    // cancelled/interrupted attempt is inspectable bookkeeping, not a summary.
    : compaction && activity.state?.facts.terminal === true
    ? (part.content === true ? "done" : "ended")
    : "notice";
  let summary: Block[] | undefined;
  if (phase === "live" || phase === "done") {
    for (let i = members.length - 1; i >= 0 && !summary; i--) {
      const body = members[i].parts.findLast((part) =>
        boundaryActivity(part)?.body?.length
      );
      if (body) summary = boundaryActivity(body)?.body;
    }
  }
  return {
    key: members[0].id,
    phase,
    current: compaction && opts.current,
    compaction,
    title: activity.title,
    detail: activity.detail,
    ...(activity.tokenRange ? { tokenRange: activity.tokenRange } : {}),
    time: newest?.time?.created,
    ...(phase === "live" ? { since: members[0].time?.created } : {}),
    summary,
    part,
  };
}

/** The newest compaction entry in the already reconciled transcript order. */
export function currentCompaction(
  keys: readonly string[],
  boundaries: Readonly<Record<string, readonly string[]>>,
  read: (id: string) => Message | undefined,
): string | undefined {
  for (let i = keys.length - 1; i >= 0; i--) {
    const member = boundaryRepresentative(boundaries[keys[i]]);
    const record = member ? read(member) : undefined;
    const part = record && sessionBoundary(record)?.part;
    const activity = part && boundaryActivity(part);
    if (
      activity?.category === "compaction" && !queued(activity)
    ) {
      return keys[i];
    }
  }
}

/** Reuse the same projection for the compatibility part registration. */
export function legacyCompactionView(
  part: PartKinds["compaction"],
  pending?: boolean,
): BoundaryView {
  const state = part.status ?? (pending ? "running" : "completed");
  const live = state === "running" || state === "queued";
  return boundaryView([{
    id: part.id,
    parts: [{
      kind: "external",
      id: part.id,
      name: "compaction",
      content: state === "completed" || undefined,
      activity: {
        kindLabel: "Compaction",
        layout: "boundary",
        category: "compaction",
        tone: state === "failed" ? "error" : "normal",
        title: state === "failed"
          ? "Compaction failed"
          : live
          ? "Compacting context"
          : "Context compacted",
        state: {
          key: live ? "running" : state,
          label: state,
          facts: { active: live, terminal: !live },
        },
      },
    }],
  }], { live, current: true })!;
}
