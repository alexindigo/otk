// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import { RequestFailure } from "./failures.ts";
import type { StateFactory } from "./state.ts";

export const TERMINAL_RUN_LABEL = "Run in terminal";
export const TERMINAL_SEND_LABEL = "Send to terminal";

export type TerminalRunMode = "submit" | "confirm";
export function terminalMenuIntent(optionHeld: boolean | undefined): {
  mode: TerminalRunMode;
  label: string;
} {
  return optionHeld
    ? { mode: "submit", label: TERMINAL_RUN_LABEL }
    : { mode: "confirm", label: TERMINAL_SEND_LABEL };
}

/** Deliver transcript text to a terminal box: confirm by default, submit only with Option/Alt. */
export function deliverTerminalText(
  terminal: {
    run(text: string, preserveWhitespace?: boolean): Promise<void>;
    paste(text: string, preserveWhitespace?: boolean): Promise<void>;
  },
  text: string,
  optionHeld: boolean | undefined,
  preserveWhitespace = true,
): Promise<void> {
  return terminalMenuIntent(optionHeld).mode === "submit"
    ? terminal.run(text, preserveWhitespace)
    : terminal.paste(text, preserveWhitespace);
}

export type TerminalRunPhase =
  | "queued"
  | "pending"
  | "submitted"
  | "cancelled"
  | "released"
  | "failed";

export interface TerminalRun {
  readonly id: string;
  readonly text: string;
  readonly mode: TerminalRunMode;
  readonly phase: TerminalRunPhase;
  readonly terminalID?: string;
}

/** The panel's write port for one attached terminal. Only the run owner calls it. */
export interface TerminalRunTarget {
  readonly terminalID: string;
  bracketedPaste(): boolean;
  paste(text: string): void;
  submit(): void;
  erase(count: number): void;
}

interface RunIntent {
  state: TerminalRun;
  resolve(): void;
  reject(cause: unknown): void;
}

interface BoxRunPorts {
  unavailable(): string | undefined;
  unavailableFailure(reason?: string): RequestFailure;
  ownFailure(cause: object): void;
  queued(): void;
}

export function normalizeRunText(text: string): string {
  return terminalPasteText(text).trim();
}

/** Keep the code's whitespace, without sending terminal control characters or trailing line breaks. */
export function terminalPasteText(text: string): string {
  return text.replace(/\r\n?/g, "\n")
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

export function runnableText(
  { selection, span }: { selection?: string; span?: string },
): string | undefined {
  return normalizeRunText(selection ?? "") || normalizeRunText(span ?? "") ||
    undefined;
}

export function runLabel(text: string, label = TERMINAL_RUN_LABEL): string {
  const [first, ...rest] = text.split("\n");
  const points = Array.from(first);
  return `${label}: ${points.slice(0, 40).join("")}${
    points.length > 40 || rest.length ? "..." : ""
  }`;
}

export function eraseCount(text: string): number {
  let count = 0;
  // Readline deletes the base and its combining marks with one DEL.
  for (const character of text) {
    if (!/[\p{Mn}\p{Me}\u200b-\u200d\ufe0e\ufe0f]/u.test(character)) count++;
  }
  return count;
}

/** Owns all programmatic terminal input for a session (decision 73). */
export class TerminalRuns {
  #store;
  #queued: RunIntent[] = [];
  #pending?: RunIntent;
  #targets = new Map<string, TerminalRunTarget>();
  // A detached PTY can outlive both its renderer and the Run/Cancel offer.
  #cleanup = new Map<string, { erase: number } | "unknown">();
  #released = false;
  #delivering = false;

  constructor(factory: StateFactory, private box: BoxRunPorts) {
    this.#store = factory({ revision: 0 });
  }

  #changed(): void {
    this.#store.update((state) => state.revision++);
  }

  get pending(): TerminalRun | undefined {
    void this.#store.state.revision;
    return this.#pending?.state;
  }

  get waiting(): boolean {
    void this.#store.state.revision;
    return this.#queued.length > 0;
  }

  ready(terminalID: string): boolean {
    void this.#store.state.revision;
    return this.#targets.has(terminalID);
  }

  request(
    text: string,
    mode: TerminalRunMode,
    preserveWhitespace = false,
  ): Promise<void> {
    const unavailable = this.box.unavailable();
    if (this.#released || unavailable) {
      return Promise.reject(this.box.unavailableFailure(unavailable));
    }
    text = preserveWhitespace
      ? terminalPasteText(text)
      : normalizeRunText(text);
    if (!text.trim()) return Promise.resolve();
    if (mode === "confirm") {
      this.#queued = this.#queued.filter((run) => {
        if (run.state.mode === "submit") return true;
        this.#end(run, "cancelled");
        return false;
      });
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.#queued.push({
      state: { id: randomID(), text, mode, phase: "queued" },
      resolve,
      reject,
    });
    this.#changed();
    this.box.queued();
    return promise;
  }

  attach(target: TerminalRunTarget): () => void {
    if (this.#released) return () => {};
    this.#targets.set(target.terminalID, target);
    this.#changed();
    return () => {
      if (this.#targets.get(target.terminalID) !== target) return;
      this.#targets.delete(target.terminalID);
      this.#changed();
    };
  }

  #end(
    run: RunIntent,
    phase: Exclude<TerminalRunPhase, "queued" | "pending">,
    cause?: unknown,
  ): void {
    run.state = { ...run.state, phase };
    if (this.#pending === run) this.#pending = undefined;
    if (phase === "failed") run.reject(cause);
    else run.resolve();
  }

  deliver(terminalID: string): void {
    const target = this.#targets.get(terminalID);
    if (!target || !this.#queued.length || this.#delivering) return;
    this.#delivering = true;
    try {
      while (this.#targets.get(terminalID) === target) {
        const run = this.#queued.shift();
        if (!run) break;
        try {
          const cleanup = this.#cleanup.get(terminalID);
          if (cleanup === "unknown") {
            this.#end(
              run,
              "failed",
              this.box.unavailableFailure(
                "The previous paste could not be cleared safely. Use a new terminal to run this command.",
              ),
            );
            continue;
          }
          if (cleanup) {
            this.#cleanup.set(terminalID, "unknown");
            target.erase(cleanup.erase);
            this.#cleanup.delete(terminalID);
          }
          const pending = this.#pending;
          const previous = pending?.state.terminalID;
          if (pending && previous && !this.cancel()) {
            this.#cleanup.set(previous, {
              erase: eraseCount(pending.state.text),
            });
            this.#end(pending, "released");
          }
          const { text, mode } = run.state;
          if (
            mode === "confirm" && /[\n\t]/.test(text) &&
            !target.bracketedPaste()
          ) {
            this.#end(
              run,
              "failed",
              new RequestFailure({
                code: "terminal.unbracketed",
                retry: "new-intent",
                diagnosticID: randomID(),
                facts: {
                  actionLabel: TERMINAL_RUN_LABEL,
                  reason:
                    "This shell would run each line at once, so OTK did not paste it.",
                },
              }),
            );
            continue;
          }
          this.#cleanup.set(terminalID, "unknown");
          target.paste(text);
          run.state = { ...run.state, terminalID };
          if (mode === "submit") {
            target.submit();
            this.#cleanup.delete(terminalID);
            this.#end(run, "submitted");
          } else {
            this.#cleanup.delete(terminalID);
            run.state = { ...run.state, phase: "pending" };
            this.#pending = run;
            run.resolve();
          }
        } catch (cause) {
          this.#end(run, "failed", cause);
          if (typeof cause === "object" && cause !== null) {
            this.box.ownFailure(cause);
          }
          this.#failQueued(cause);
          throw cause;
        }
      }
    } finally {
      this.#delivering = false;
      this.#changed();
    }
  }

  #act(
    expected: TerminalRun | undefined,
    phase: "submitted" | "cancelled",
    write: (target: TerminalRunTarget, text: string) => void,
  ): boolean {
    const run = this.#pending;
    const id = run?.state.terminalID;
    const target = id && this.#targets.get(id);
    if (!run || run.state !== expected || !id || !target) return false;
    try {
      write(target, run.state.text);
      this.#end(run, phase);
      return true;
    } catch (cause) {
      this.#cleanup.set(id, "unknown");
      this.#end(run, "failed", cause);
      throw cause;
    } finally {
      if (!this.#delivering) this.#changed();
    }
  }

  confirm(expected = this.pending): boolean {
    return this.#act(expected, "submitted", (target) => target.submit());
  }

  cancel(expected = this.pending): boolean {
    return this.#act(
      expected,
      "cancelled",
      (target, text) => target.erase(eraseCount(text)),
    );
  }

  input(terminalID: string): void {
    if (this.#cleanup.has(terminalID)) this.#cleanup.set(terminalID, "unknown");
    if (this.#pending?.state.terminalID !== terminalID) return;
    this.#end(this.#pending, "released");
    this.#changed();
  }

  present(terminalIDs: readonly string[]): void {
    const terminalID = this.#pending?.state.terminalID;
    for (const id of this.#cleanup.keys()) {
      if (!terminalIDs.includes(id)) this.#cleanup.delete(id);
    }
    if (terminalID && !terminalIDs.includes(terminalID)) this.input(terminalID);
  }

  #failQueued(cause: unknown): void {
    for (const run of this.#queued.splice(0)) this.#end(run, "failed", cause);
  }

  fail(cause: object): void {
    this.box.ownFailure(cause);
    if (!this.#queued.length) return;
    this.#failQueued(cause);
    this.#changed();
  }

  hidden(): void {
    if (!this.#queued.length) return;
    this.#failQueued(this.box.unavailableFailure());
    this.#changed();
  }

  release(): void {
    this.#released = true;
    this.#targets.clear();
    this.#cleanup.clear();
    if (this.#pending) this.#end(this.#pending, "released");
    this.#failQueued(this.box.unavailableFailure());
    this.#changed();
  }
}
