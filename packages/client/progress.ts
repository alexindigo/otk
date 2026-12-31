// SPDX-License-Identifier: LGPL-3.0-only
import { nativePermitWait, type ProgressFacts } from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import {
  browserEnvironment,
  type ClientEnvironment,
  type EnvironmentTimer,
} from "./environment.ts";
import { elapsed, remaining } from "./format.ts";
import { equalRecordContent } from "./reconcile-keyed.ts";

export interface ProgressDisplay {
  busy: boolean;
  text: string;
  stalled?: boolean;
  rate?: number;
  eta?: [number, number];
}
/** Routine summaries retain their facts, but no longer claim initial indexing. */
export function progressBusy(facts: ProgressFacts): boolean {
  return facts.phase !== "ready" && facts.discovery !== "complete";
}
function waiting(reason: string | undefined, page: boolean): string {
  if (reason === nativePermitWait) return nativePermitWait;
  if (reason === "queued behind current work") {
    return page
      ? "waiting for another session to load"
      : "waiting for the open session to load first";
  }
  if (reason === "paused with no viewers") {
    return "paused while no window is open";
  }
  if (reason === "waiting for publication credit") {
    return "waiting for this window to catch up";
  }
  if (reason === "paused for memory capacity") {
    return "waiting for memory to become available";
  }
  if (reason === "waiting for the background work budget") {
    return "taking a short pause";
  }
  if (
    reason === "native unavailable" || reason === "waiting for native data" ||
    reason === "waiting for the newest page" ||
    reason === "waiting for an earlier page"
  ) {
    return page
      ? "waiting for opencode to respond"
      : "opencode isn't responding";
  }
  return "waiting for more information";
}

/** One estimator per scope generation; work time excludes readiness/I/O waits. */
export class ProgressEstimate {
  #last?: ProgressFacts;
  #rate?: number;
  #variance = 0;
  get phase(): ProgressFacts["phase"] | undefined {
    return this.#last?.phase;
  }
  update(facts: ProgressFacts): void {
    const last = this.#last;
    if (
      !last || last.generation !== facts.generation ||
      facts.completed < last.completed
    ) {
      this.#rate = undefined;
      this.#variance = 0;
    } else {
      const ms = facts.activeMs - last.activeMs;
      const done = facts.completed - last.completed;
      if (ms > 0) {
        const sample = done * 1000 / ms;
        if (this.#rate === undefined && done > 0) this.#rate = sample;
        else if (this.#rate !== undefined) {
          const difference = sample - this.#rate;
          this.#rate += 0.3 * difference;
          this.#variance = 0.7 * (this.#variance + 0.3 * difference ** 2);
        }
      }
    }
    this.#last = { ...facts };
  }
  display(label: string, now: number): ProgressDisplay {
    const facts = this.#last;
    if (!facts) return { busy: false, text: "" };
    const busy = progressBusy(facts);
    if (!busy) return { busy: false, text: "" };
    const elapsedMs = Math.max(0, now - facts.started),
      elapsedText = elapsed(elapsedMs).text;
    const page = facts.phase === "reading" || facts.phase === "queued";
    const stalled = now - facts.advanced >= 45000;
    const count = facts.eligible === null
      ? `${facts.completed} found`
      : `${facts.completed} of ${facts.eligible}`;
    if (stalled) {
      return {
        busy,
        stalled,
        text: page
          ? `Still loading ${
            label.replace(/^Loading /, "")
          } (${elapsedText}): ${
            waiting(
              facts.wait ?? (facts.phase === "queued"
                ? "queued behind current work"
                : undefined),
              true,
            )
          }`
          : `${label}: ${count}. No progress for ${
            elapsed(now - facts.advanced).text
          }, ${waiting(facts.wait, false)}`,
      };
    }
    const rate = this.#rate;
    let eta: [number, number] | undefined;
    if (!stalled && !facts.wait && rate && facts.eligible !== null) {
      const left = Math.max(0, facts.eligible - facts.completed);
      const spread = Math.sqrt(this.#variance);
      eta = spread / rate > 0.35
        ? [left / (rate + spread), left / Math.max(rate * 0.2, rate - spread)]
        : [left / rate, left / rate];
    }
    const low = eta && remaining(eta[0] * 1000, "minute").text;
    const high = eta && remaining(eta[1] * 1000, "minute").text;
    const estimate = eta
      ? low === high ? `, about ${low} left` : `, about ${low}-${high} left`
      : "";
    return {
      busy,
      text: page
        ? `${label}...${elapsedMs >= 10000 ? ` ${elapsedText}` : ""}`
        : `${label}: ${count}${estimate}`,
      rate,
      eta,
    };
  }
}

/** Shared framework-free clock/publication owner, capped at one update per second. */
export interface ProgressOwner {
  subscribe(listener: () => void): () => void;
  reset(key: string): void;
  receive(key: string, facts: ProgressFacts): void;
  snapshot(facts: readonly ProgressFacts[]): void;
  has(directory: string): boolean;
  phase(directory: string): ProgressFacts["phase"] | undefined;
  display(key: string, label: string, at?: number): ProgressDisplay;
  stop(): void;
}

export function scopedProgressDisplay(
  owner: ProgressOwner,
  directory: string | undefined,
  label: string,
  at?: number,
): ProgressDisplay {
  if (!directory) return owner.display("", label, at);
  if (owner.has(directory)) return owner.display(directory, label, at);
  if (owner.phase("") === "enumerating") return owner.display("", label, at);
  return { busy: false, text: "" };
}

export function createProgress(
  factory: StateFactory = createState,
  environment: ClientEnvironment = browserEnvironment(),
): ProgressOwner {
  const state = factory({ keys: {} as Record<string, number> });
  const estimates = new Map<string, ProgressEstimate>();
  const published = new Map<
    string,
    ProgressDisplay & { phase: ProgressFacts["phase"] | undefined }
  >();
  const active = new Set<string>();
  let timer: EnvironmentTimer | undefined;
  const tick = () => {
    const changed: string[] = [];
    const now = environment.now();
    for (const [key, estimate] of estimates) {
      // The caller supplies its own label. Compare the changing presentation
      // with a fixed label so that clock time alone is never an invalidation.
      const next = {
        ...estimate.display("Loading progress", now),
        phase: estimate.phase,
      };
      if (equalRecordContent(published.get(key), next)) continue;
      published.set(key, next);
      changed.push(key);
    }
    for (const key of published.keys()) {
      if (estimates.has(key)) continue;
      published.delete(key);
      changed.push(key);
    }
    if (changed.length) {
      state.update((draft) => {
        for (const key of changed) draft.keys[key] = (draft.keys[key] ?? 0) + 1;
      });
    }
    if (!active.size) {
      environment.clearInterval(timer);
      timer = undefined;
    }
  };
  function phase(directory: string): ProgressFacts["phase"] | undefined {
    void state.state.keys[directory];
    return estimates.get(directory)?.phase;
  }
  function receive(key: string, facts: ProgressFacts) {
    let estimate = estimates.get(key);
    if (!estimate) estimates.set(key, estimate = new ProgressEstimate());
    estimate.update(facts);
    if (progressBusy(facts)) active.add(key);
    else active.delete(key);
    timer ??= environment.setInterval(tick, 1000);
  }
  return {
    subscribe: state.subscribe,
    reset(key: string) {
      estimates.delete(key);
      active.delete(key);
      if (published.has(key)) timer ??= environment.setInterval(tick, 1000);
    },
    receive,
    snapshot(facts) {
      const keys = new Set(facts.map((value) => value.directory ?? ""));
      for (const key of estimates.keys()) {
        if (keys.has(key)) continue;
        estimates.delete(key);
        active.delete(key);
      }
      for (const value of facts) receive(value.directory ?? "", value);
      timer ??= environment.setInterval(tick, 1000);
    },
    has: (directory) => phase(directory) !== undefined,
    phase,
    display(
      key: string,
      label: string,
      at = environment.now(),
    ): ProgressDisplay {
      void state.state.keys[key];
      return estimates.get(key)?.display(label, at) ??
        { busy: false, text: "" };
    },
    stop() {
      environment.clearInterval(timer);
      timer = undefined;
      estimates.clear();
      published.clear();
      active.clear();
    },
  };
}
