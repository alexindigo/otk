// SPDX-License-Identifier: LGPL-3.0-only
/** A thin labeled runner. A story is a name and a list of labeled steps run in
 * order; a failure names the step and reports what was still in flight: the
 * last revisions the client accepted, pending calls and open subscriptions. */
import type { FakeHost } from "./fake-host.ts";
import { show } from "./waits.ts";

export interface StoryStep {
  readonly label: string;
  run(): void | Promise<void>;
}

export interface StoryOptions {
  /** The scripted host; its violations fail the step that produced them. */
  host?: FakeHost;
  /** Extra revisions to report (for example a client owner's own). */
  revisions?: () => unknown;
  /** Disposal, run in reverse order after the story, pass or fail. */
  cleanup?: (() => void | Promise<void>)[];
}

export class StoryFailure extends Error {
  constructor(
    readonly story: string,
    readonly step: string,
    readonly report: StoryReport,
    cause: unknown,
  ) {
    super(
      [
        `story "${story}" failed at step "${step}": ${message(cause)}`,
        `  completed steps: ${report.completed.join(" > ") || "(none)"}`,
        `  last accepted revisions: ${show(report.revisions)}`,
        `  pending calls: ${report.pending.join("; ") || "(none)"}`,
        `  open subscriptions: ${report.subscriptions.join("; ") || "(none)"}`,
        ...(report.violations.length
          ? [`  host violations: ${report.violations.join("; ")}`]
          : []),
      ].join("\n"),
      { cause },
    );
    this.name = "StoryFailure";
  }
}

export interface StoryReport {
  completed: string[];
  revisions: unknown;
  pending: string[];
  subscriptions: string[];
  violations: string[];
}

export function step(
  label: string,
  run: () => void | Promise<void>,
): StoryStep {
  return { label, run };
}

/** Run the steps in order; falsy entries are skipped (conditional steps). */
export async function story(
  name: string,
  options: StoryOptions,
  steps: readonly (StoryStep | false | null | undefined)[],
): Promise<void> {
  const completed: string[] = [];
  try {
    for (const current of steps) {
      if (!current) continue;
      try {
        await current.run();
        const violation = options.host?.violation();
        if (violation) throw new Error(`host violation: ${violation}`);
      } catch (cause) {
        throw new StoryFailure(
          name,
          current.label,
          report(options, completed),
          cause,
        );
      }
      completed.push(current.label);
    }
  } finally {
    for (const dispose of [...(options.cleanup ?? [])].reverse()) {
      await dispose();
    }
  }
}

function report(options: StoryOptions, completed: string[]): StoryReport {
  const host = options.host?.describe();
  return {
    completed: [...completed],
    revisions: {
      ...(host ? { host: host.accepted } : {}),
      ...(options.revisions ? { client: options.revisions() } : {}),
    },
    pending: host?.pending ?? [],
    subscriptions: host?.subscriptions ?? [],
    violations: host?.violations ?? [],
  };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
