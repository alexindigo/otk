// SPDX-License-Identifier: LGPL-3.0-only
import type { DiagnosticSink, ProgressFacts, ServerFrame } from "@otk/protocol";
import { assertServingTurn } from "@otk/harness";

export type StartupPhase = (phase: string) => void;

/** Same wall-clock epoch as the external pulse client, with a monotone source. */
export function startupUnixUs(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 1000);
}

export function startupSlices(
  diagnostic: DiagnosticSink,
): import("./diagnostics.ts").SectionObserver {
  let slice = 0;
  let seedSlice = 0;
  return function logSlice(name, _elapsedMs, details) {
    if (name === "index:history-worker-commit") {
      diagnostic("debug", "OTK startup worker commit", {
        unixUs: startupUnixUs(),
        packet: details?.packet,
        workerUs: details?.workerUs,
        commitUs: details?.commitUs,
      });
      return;
    }
    const seed = /^index:seed-(prepare|install)-(start|end)$/.exec(name);
    if (seed) {
      const [, work, phase] = seed;
      if (phase === "start") seedSlice++;
      diagnostic("debug", "OTK startup seed slice", {
        phase,
        work,
        slice: seedSlice,
        unixUs: startupUnixUs(),
        ...details,
      });
      return;
    }
    if (
      name !== "index:history-slice-start" && name !== "index:history-slice-end"
    ) return;
    const phase = name === "index:history-slice-start" ? "start" : "end";
    if (phase === "start") slice++;
    diagnostic("debug", "OTK startup slice", {
      phase,
      slice,
      unixUs: startupUnixUs(),
      ...(phase === "end" ? details : {}),
    });
  };
}

/** A seed span covers only work in one turn, never an I/O yield or worker ack. */
export function beginSeedSlice(
  section: import("./diagnostics.ts").SectionObserver,
  work: "prepare" | "install",
  budgetMs: number,
  now: () => number = () => performance.now(),
): (rows?: number) => void {
  assertServingTurn();
  const started = now();
  section(`index:seed-${work}-start`, 0);
  return function endSeedSlice(rows = 0) {
    const elapsed = now() - started;
    const micros = Math.round(elapsed * 1000);
    section(`index:seed-${work}-end`, elapsed, {
      rows,
      budgetUs: Math.round(budgetMs * 1000),
      assemblyUs: work === "prepare" ? micros : 0,
      transactionUs: 0,
      publicationUs: work === "install" ? micros : 0,
    });
  };
}

/** A process-scoped milestone is emitted only on its first observation. */
export function startupPhases(
  diagnostic: DiagnosticSink,
  now: () => number = () => performance.now(),
): StartupPhase {
  const seen = new Set<string>();
  return function mark(phase) {
    if (seen.has(phase)) return;
    seen.add(phase);
    diagnostic("info", "OTK startup", {
      phase,
      elapsedMs: Math.round(now()),
      ...(phase === "native-ready" || phase === "history-complete"
        ? { unixUs: startupUnixUs() }
        : {}),
    });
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
