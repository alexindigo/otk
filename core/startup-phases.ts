// SPDX-License-Identifier: LGPL-3.0-only
import type { DiagnosticSink, ProgressFacts, ServerFrame } from "@otk/protocol";

export type StartupPhase = (phase: string) => void;

/** A process-scoped milestone is emitted only on its first observation. */
export function startupPhases(
  diagnostic: DiagnosticSink,
  now: () => number = () => performance.now(),
): StartupPhase {
  const seen = new Set<string>();
  return function mark(phase) {
    if (seen.has(phase)) return;
    seen.add(phase);
    diagnostic("info", "OTK startup", { phase, elapsedMs: Math.round(now()) });
  };
}

/** Sample the worker's admitted digest progress, not the V2 SSE queue. */
export function startupDigestIdle(values: readonly ProgressFacts[]): boolean {
  return values.length > 0 &&
    values.every((value) => value.phase === "ready" && value.queued === 0);
}

/** Count delivery, not arrival or an empty loading frame. */
export function startupFramePhase(frame: ServerFrame): string | undefined {
  if (frame.t === "welcome") return "first-browser-welcome";
  if (frame.t === "load.chunk") {
    if (frame.data.kind === "session-list" && frame.data.items.length) {
      return "first-session-list-chunk";
    }
    if (frame.data.kind === "message-page" && frame.data.page) {
      return "first-transcript-chunk";
    }
  }
  if (frame.t === "request.result" && frame.outcome.ok) {
    const result = frame.outcome.result as
      | {
        load?: { scope?: { kind?: string }; state?: string };
        items?: unknown[];
      }
      | null
      | undefined;
    if (
      result?.load?.state === "loading" &&
      result.load.scope?.kind === "project-sessions" &&
      result.items?.length
    ) return "first-session-list-retained";
    if (result?.load?.state !== "complete") return;
    switch (result.load.scope?.kind) {
      case "project-sessions":
        return "first-session-list-answered";
      case "session-messages":
        return "first-transcript-answered";
    }
  }
}
