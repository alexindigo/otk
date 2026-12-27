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
  /** Further servers of the story; their violations fail it too. */
  others?: readonly FakeHost[];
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
  const hosts = [options.host ?? [], options.others ?? []].flat();
  const completed: string[] = [];
  let failure: StoryFailure | undefined;
  for (const current of steps) {
    if (!current) continue;
    try {
      await runStep(current, hosts);
    } catch (cause) {
      failure = new StoryFailure(
        name,
        current.label,
        report(options, completed),
        cause,
      );
      break;
    }
    completed.push(current.label);
  }
  const errors = await cleanUp(options.cleanup ?? []);
  // A failed step often breaks its cleanup too; the step is what to report.
  if (failure) throw failure;
  if (errors.length) {
    throw new AggregateError(errors, `story "${name}" failed to clean up`);
  }
}

/** Run one step until it ends or the host records a violation: the host never
 * answers an unscripted call, so a step awaiting one would not end by itself. */
async function runStep(
  current: StoryStep,
  hosts: readonly FakeHost[],
): Promise<void> {
  const refuse = (violation: string): never => {
    throw new Error(`host violation: ${violation}`);
  };
  await Promise.race([
    current.run(),
    ...hosts.map((host) => host.violated.then(refuse)),
  ]);
  for (const host of hosts) {
    const violation = host.violation();
    if (violation) refuse(violation);
  }
}

/** Run every disposal, last first, and return what they threw. */
async function cleanUp(
  disposals: readonly (() => void | Promise<void>)[],
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const dispose of [...disposals].reverse()) {
    try {
      await dispose();
    } catch (cause) {
      errors.push(cause);
    }
  }
  return errors;
}

function report(options: StoryOptions, completed: string[]): StoryReport {
  const host = options.host?.describe();
  const others = (options.others ?? []).map((other) => other.describe());
  const all = [host ?? [], others].flat();
  return {
    completed: [...completed],
    revisions: {
      ...(host ? { host: host.accepted } : {}),
      ...(options.revisions ? { client: observed(options.revisions) } : {}),
    },
    pending: all.flatMap(({ pending }) => pending),
    subscriptions: all.flatMap(({ subscriptions }) => subscriptions),
    violations: all.flatMap(({ violations }) => violations),
  };
}

/** A broken step can leave nothing to read; say so instead of hiding it. */
function observed(read: () => unknown): unknown {
  try {
    return read();
  } catch (cause) {
    return `(unreadable: ${message(cause)})`;
  }
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
