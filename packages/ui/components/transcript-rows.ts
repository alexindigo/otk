// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActivityGroup,
  type BoundaryView,
  boundaryView,
  currentCompaction,
  equalRecordContent,
  reconcileKeyed,
  type RecordProjection,
  revertFlowBoundary,
  revertRecordKey,
  type SessionRevertState,
  type TranscriptInteraction,
  type TranscriptReply,
  type TranscriptState,
  type TurnPathCollapseState,
} from "@otk/client";
import type { Message, Part, Preferences } from "@otk/protocol";
import type { PartPresentation } from "../registries/renderers.ts";
import {
  activityGroupDisclosure,
  activityGroupRenderable,
} from "./activity-group.ts";
import { renderablePartPresentation } from "./message-layout.ts";

export interface RenderableTranscriptRows {
  keys: string[];
  completions: Map<string, ActivityGroup>;
  boundaries: Map<string, BoundaryView>;
  /** Each shown gap marker's run of gap keys, newest first. */
  gapRuns: Map<string, readonly string[]>;
  showOlder: boolean;
}

export function transcriptRowMeasurementKey(input: {
  key: string;
  isGap: boolean;
  recordRevision: number;
  completionRevision: number;
  collapse: TurnPathCollapseState;
}): string {
  if (input.isGap) return input.key;
  const fold = input.collapse.folds.get(input.key);
  if (fold) {
    return `${input.key}:fold:${fold.rowKeys.length}:${fold.actions}:${fold.errors}`;
  }
  const leading = input.collapse.leadingWork.get(input.key);
  const settled = input.collapse.settledReplies.has(input.key) ? 1 : 0;
  const leadingTag = leading
    ? `${leading.rowKeys.length}:${leading.stops.length}`
    : "0";
  return `${input.key}:${input.recordRevision}:${input.completionRevision}:${settled}:${leadingTag}`;
}

export function stagedRevertRevealKey(
  state: SessionRevertState,
  hasRow: (key: string) => boolean,
): string | undefined {
  const boundary = revertFlowBoundary(state);
  if (!boundary || state.phase === "confirming") return;
  const key = revertRecordKey(boundary);
  return hasRow(key) ? key : undefined;
}

/**
 * One marker per consecutive run of gap keys among the shown rows. The marker
 * is the run's newest gap (`gapOrder` is newest first) and carries the run.
 */
export function collapseAdjacentGaps(
  keys: readonly string[],
  gapOrder: Iterable<string>,
): { keys: string[]; runs: Map<string, readonly string[]> } {
  const rank = new Map([...gapOrder].map((key, at) => [key, at]));
  const shown: string[] = [];
  const runs = new Map<string, readonly string[]>();
  let run: string[] = [];
  const close = () => {
    if (!run.length) return;
    run.sort((a, b) => rank.get(a)! - rank.get(b)!);
    shown.push(run[0]);
    runs.set(run[0], run);
    run = [];
  };
  for (const key of keys) {
    if (rank.has(key)) run.push(key);
    else {
      close();
      shown.push(key);
    }
  }
  close();
  return { keys: shown, runs };
}

/**
 * Fill every gap in a marker's run, newest first, through the existing bridge
 * per gap. A gap is bridged again while each pass changes the published gaps;
 * a failed gap or a pass without progress ends the run.
 */
export async function bridgeGapRun(
  run: readonly string[],
  bridge: (key: string) => Promise<void> | undefined,
  gaps: () => readonly { key: string; state: string }[],
): Promise<void> {
  for (const key of run) {
    for (;;) {
      const before = gaps();
      const gap = before.find((item) => item.key === key);
      if (!gap || gap.state === "failed") break;
      await bridge(key);
      if (gaps() === before) break;
    }
  }
}

/** Display membership only: canonical records and source acquisition stay intact. */
export function projectRenderableTranscriptRows(input: {
  records: RecordProjection;
  replies: Readonly<Record<string, TranscriptReply>>;
  read(id: string): Message | undefined;
  interaction: TranscriptInteraction;
  prefs: Preferences;
  present(part: Part, reply: TranscriptReply): PartPresentation;
  recovery?(reply: TranscriptReply): "recovering" | "unavailable" | undefined;
  confirmationID?: string;
  progressID?: string;
  revertKey?: string;
  gapKeys?: ReadonlySet<string>;
  olderBoundary?: string;
  olderPage?: Pick<TranscriptState, "olderCursor" | "retryOlderPage"> & {
    gaps: readonly Pick<TranscriptState["gaps"][number], "older">[];
  };
  loading?: boolean;
  paging?: boolean;
  exhausted?: boolean;
  continuity?: "loading" | "ready" | "missing";
}, previous?: RenderableTranscriptRows): RenderableTranscriptRows {
  const { records, read } = input;
  const keys: string[] = [];
  const completions = new Map<string, ActivityGroup>();
  const boundaries = new Map<string, BoundaryView>();
  const current = currentCompaction(records.keys, records.boundaries, read);
  for (const key of records.keys) {
    if (input.gapKeys?.has(key) || key === input.revertKey) {
      keys.push(key);
      continue;
    }
    const group = records.groups[key];
    if (group) {
      const footer = group.completionOf;
      if (
        group.silent && footer && records.completions[footer] === key &&
        input.replies[footer]?.message.role === "assistant"
      ) {
        const old = previous?.completions.get(footer);
        completions.set(
          footer,
          old && equalRecordContent(old, group) ? old : group,
        );
      } else if (
        activityGroupRenderable(group, () => {
          const { kind, input: context } = activityGroupDisclosure(
            group,
            () => input.prefs,
          );
          return input.interaction.disclosures.bind(
            kind,
            input.interaction.identify(group.key),
            context,
          );
        })
      ) keys.push(key);
      continue;
    }
    const members = records.boundaries[key];
    if (members) {
      const boundary = boundaryView(members.flatMap((id) => read(id) ?? []), {
        live: !!input.progressID && members.includes(input.progressID),
        current: key === current,
      });
      if (boundary) {
        const old = previous?.boundaries.get(key);
        boundaries.set(
          key,
          old && equalRecordContent(old, boundary) ? old : boundary,
        );
        keys.push(key);
        continue;
      }
    }
    const reply = input.replies[key];
    if (!reply) continue;
    if (
      reply.message.role === "assistant" ||
      reply.runStatus?.state === "failed" ||
      reply.message.id === input.progressID ||
      reply.message.id === input.confirmationID || input.recovery?.(reply) ||
      reply.segments.some((segment) =>
        segment.parts.some((part) =>
          renderablePartPresentation(
            part,
            (value) => input.present(value, reply),
          )
        )
      )
    ) keys.push(key);
  }
  const collapsed = collapseAdjacentGaps(keys, input.gapKeys ?? []);
  // Live history uses acquired cursors only. The standalone boundary belongs
  // to callers without a transcript owner.
  const { olderPage } = input;
  const olderBoundary = olderPage
    ? olderPage.olderCursor ?? olderPage.gaps[0]?.older
    : input.olderBoundary;
  const showOlder = olderBoundary !== undefined &&
    (!olderPage || !!olderPage.retryOlderPage) &&
    !input.exhausted && !input.loading && !input.paging &&
    input.continuity !== "missing";
  const ordered = reconcileKeyed(
    previous?.keys,
    collapsed.keys,
    (key) => key,
  );
  const sameCompletions = previous?.completions.size === completions.size &&
    [...completions].every(([key, value]) =>
      previous.completions.get(key) === value
    );
  const sameBoundaries = previous?.boundaries.size === boundaries.size &&
    [...boundaries].every(([key, value]) =>
      previous.boundaries.get(key) === value
    );
  const sameRuns = previous?.gapRuns.size === collapsed.runs.size &&
    [...collapsed.runs].every(([key, run]) =>
      equalRecordContent(previous.gapRuns.get(key), run)
    );
  if (
    previous && ordered === previous.keys && sameCompletions &&
    sameBoundaries && sameRuns && showOlder === previous.showOlder
  ) return previous;
  return {
    keys: ordered,
    completions: sameCompletions ? previous!.completions : completions,
    boundaries: sameBoundaries ? previous!.boundaries : boundaries,
    gapRuns: sameRuns ? previous!.gapRuns : collapsed.runs,
    showOlder,
  };
}
