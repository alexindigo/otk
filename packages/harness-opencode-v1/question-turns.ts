// SPDX-License-Identifier: LGPL-3.0-only
import type { QuestionStepFact } from "@otk/contract";
import {
  type NativeTurnTiming,
  TurnTimingAccumulator,
  type TurnTimingEvidence,
} from "./native-turn-timing.ts";

export type QuestionStep = QuestionStepFact;

interface QuestionTurnBoundary {
  turnID: string;
  firstID: string;
  lastID: string;
  calls: readonly string[];
  timing?: NativeTurnTiming;
}

/** Keeps discovery with the acquired prompt's lifetime; it never computes or
 * stores a competing boundary. Same-parent native step edges request reread. */
export class QuestionTurnWatch {
  #parent?: string;

  edge(parent: string | undefined, question = false): boolean {
    if (!parent) return false;
    if (question) this.#parent = parent;
    return this.#parent === parent;
  }

  seed(
    parent: string | undefined,
    boundaries:
      | readonly Pick<QuestionTurnBoundary, "turnID" | "calls">[]
      | undefined,
  ): void {
    if (
      parent &&
      boundaries?.some((boundary) =>
        boundary.turnID === parent && boundary.calls.length
      )
    ) {
      this.#parent = parent;
    }
  }
}

function closeAtQuestion(step: QuestionStep): TurnTimingEvidence {
  const at = step.questions[0]?.askedAt;
  const timing = step.timing;
  if (at === undefined || at < timing.start || timing.unknown === "migration") {
    return {
      ...timing,
      end: undefined,
      terminal: true,
      unknown: timing.unknown ?? "missing-end",
    };
  }
  // Non-question tools belong to the step that dispatched them, even if
  // they finish after the question was displayed. Never move their work to
  // the next model step. The shared accumulator still subtracts user waits.
  const end = timing.busy.reduce(
    (latest, interval) => Math.max(latest, interval.end),
    at,
  );
  return {
    ...timing,
    end,
    terminal: true,
    unknown: timing.unknown === "missing-end"
      ? "incomplete-evidence"
      : timing.unknown ?? (!timing.busy.length && at > timing.start
        ? "incomplete-evidence"
        : undefined),
  };
}

/** Group complete, ordered native steps. Never create an agent turn on answer
 * settlement: the next native model step is the first possible continuation. */
export function questionTurnBoundaries(
  steps: readonly QuestionStep[],
): QuestionTurnBoundary[] {
  const affected = new Set(
    steps.filter((step) => step.questions.length).map((step) => step.turnID),
  );
  const turns: QuestionTurnBoundary[] = [];
  let first: QuestionStep | undefined;
  let last: QuestionStep | undefined;
  let timing = new TurnTimingAccumulator();
  function finish(calls: readonly string[]) {
    if (!first || !last) return;
    turns.push({
      turnID: first.turnID,
      firstID: first.messageID,
      lastID: last.messageID,
      calls,
      timing: timing.result(),
    });
    first = last = undefined;
    timing = new TurnTimingAccumulator();
  }
  for (const step of steps) {
    if (step.turnID !== first?.turnID) finish([]);
    if (!affected.has(step.turnID)) continue;
    first ??= step;
    last = step;
    if (step.questions.length) {
      timing.add(closeAtQuestion(step));
      finish(step.questions.map(({ callID }) => callID));
    } else {
      timing.add(step.timing);
    }
  }
  finish([]);
  return turns;
}
