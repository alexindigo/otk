// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActivityGroup,
  type BoundaryView,
  boundaryView,
  currentCompaction,
  equalRecordContent,
  reconcileKeyed,
  type RecordProjection,
  type TranscriptInteraction,
  type TranscriptReply,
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
  showOlder: boolean;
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
  // This is an acquired source boundary, not a row or a visual count.
  const showOlder = input.olderBoundary !== undefined && !input.exhausted &&
    !input.loading && !input.paging && input.continuity !== "missing";
  const ordered = reconcileKeyed(previous?.keys, keys, (key) => key);
  const sameCompletions = previous?.completions.size === completions.size &&
    [...completions].every(([key, value]) =>
      previous.completions.get(key) === value
    );
  const sameBoundaries = previous?.boundaries.size === boundaries.size &&
    [...boundaries].every(([key, value]) =>
      previous.boundaries.get(key) === value
    );
  if (
    previous && ordered === previous.keys && sameCompletions &&
    sameBoundaries && showOlder === previous.showOlder
  ) return previous;
  return {
    keys: ordered,
    completions: sameCompletions ? previous!.completions : completions,
    boundaries: sameBoundaries ? previous!.boundaries : boundaries,
    showOlder,
  };
}
