// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessSink } from "@otk/harness";

/** Async work captures this connection's port, never a replacement's sink. */
export function connectionPublication(
  sink: HarnessSink,
  signal: AbortSignal,
): HarnessSink {
  return {
    index: sink.index,
    retainedSessions: sink.retainedSessions,
    ...(sink.retainedTerminalSessions && {
      retainedTerminalSessions(candidates: readonly string[]) {
        return signal.aborted ? [] : sink.retainedTerminalSessions!(candidates);
      },
    }),
    error: (value) => {
      if (!signal.aborted) sink.error?.(value);
    },
    projectSeeds: (values, current = () => true) => {
      if (!signal.aborted && current()) {
        return sink.projectSeeds?.(values, () => !signal.aborted && current());
      }
    },
    projectMetadata: (project, source) =>
      !signal.aborted && (sink.projectMetadata?.(project, source) ?? false),
    projectAuthority: (activity) => {
      if (!signal.aborted) sink.projectAuthority?.(activity);
    },
    connection: (state) => {
      if (!signal.aborted) sink.connection(state);
    },
    indexReset: (entries) => {
      if (!signal.aborted) sink.indexReset(entries);
    },
    indexUpsert: (entry, current = () => true) => {
      if (!signal.aborted) {
        return sink.indexUpsert(entry, () => !signal.aborted && current());
      }
    },
    indexRemove: (id, current = () => true) => {
      if (!signal.aborted && current()) {
        return sink.indexRemove(id, () => !signal.aborted && current());
      }
    },
    content: (id, event, clock) => {
      if (!signal.aborted) sink.content(id, event, clock);
    },
    heldContent: (id, event) => {
      if (!signal.aborted) sink.heldContent?.(id, event);
    },
    heldRepair: (id, target) => {
      if (!signal.aborted) sink.heldRepair?.(id, target);
    },
    ...(sink.joinPublication && {
      joinPublication: (current: () => boolean, ready?: boolean) =>
        sink.joinPublication!(() => !signal.aborted && current(), ready),
    }),
    historyStarted: () => {
      if (!signal.aborted) sink.historyStarted?.();
    },
    bootstrapComplete: () => {
      if (!signal.aborted) sink.bootstrapComplete();
    },
    invalidate: (value) => {
      if (!signal.aborted) sink.invalidate(value);
    },
  };
}
