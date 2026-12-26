// SPDX-License-Identifier: LGPL-3.0-only
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { PipeResult, Process, ProcessWaitResult } from "@otk/contract";
import type {
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { childEnvironment } from "./environment.ts";

/** The members this adapter needs from the place's process facet. */
export type ClaudeProcess = Pick<Process, "signal" | "wait"> & {
  pipe: NonNullable<Process["pipe"]>;
};

const stderrLimit = 8 * 1024;
const unknownExitCode = 1;

/** Keep the last part of a text stream, for error reports only. */
export class TextTail {
  #text = "";
  constructor(private readonly limit = stderrLimit) {}

  add(text: string): void {
    this.#text = (this.#text + text).slice(-this.limit);
  }

  get text(): string {
    return this.#text;
  }
}

/** The facet takes bare signal names; Node uses the SIG prefix. */
export function bareSignal(signal: string): string {
  return signal.replace(/^SIG/, "");
}

/** Node reports either an exit code or a signal. The SDK reads neither as
 * success, so an outcome the place cannot tell is reported as a failed exit. */
export function exitArguments(
  { code, signal }: ProcessWaitResult,
): [number | null, NodeJS.Signals | null] {
  if (signal) {
    return [null, `SIG${bareSignal(signal)}` as NodeJS.Signals];
  }
  return [code ?? unknownExitCode, null];
}

function failure(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  const text = (cause as { text?: unknown } | null)?.text;
  return new Error(
    typeof text === "string" ? text : "Cannot start the Claude Code process",
  );
}

/** Adapts one piped process in the place to the child the SDK expects.
 * It returns at once; input written before the pipe is ready is held. */
export class PlaceChild extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr = new TextTail();
  readonly #life = new AbortController();
  readonly #ready: Promise<PipeResult>;
  readonly #ended = Promise.withResolvers<void>();
  #killed = false;
  #finished = false;
  #exitCode: number | null = null;
  #signalCode: NodeJS.Signals | null = null;

  constructor(
    private readonly process: ClaudeProcess,
    options: SpawnOptions,
    /** Owned by the adapter: it outlives any single call. */
    lifetime: AbortSignal,
  ) {
    super();
    const stop = () => {
      this.#killed ||= !this.#finished;
      this.#life.abort();
    };
    for (const signal of [lifetime, options.signal]) {
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    }
    void this.#ended.promise.then(() => {
      lifetime.removeEventListener("abort", stop);
      options.signal.removeEventListener("abort", stop);
    });
    this.#ready = this.process.pipe({
      argv: [options.command, ...options.args],
      cwd: options.cwd,
      ...childEnvironment(options.env),
    }, { signal: this.#life.signal });
    const writer = this.#ready.then((run) => run.stdin.getWriter());
    const reader = this.#ready.then((run) => run.stdout.getReader());
    void writer.catch(ignore);
    void reader.catch(ignore);
    this.stdin = new Writable({
      write(chunk: Uint8Array, _encoding, done) {
        writer.then((to) => to.write(new Uint8Array(chunk)))
          .then(() => done(), done);
      },
      final(done) {
        writer.then((to) => to.close()).then(() => done(), () => done());
      },
    });
    this.stdin.on("error", ignore);
    this.stdout = new Readable({
      read() {
        reader.then((from) => from.read()).then(
          ({ done, value }) => this.push(done ? null : value),
          () => this.push(null),
        );
      },
    });
    void this.#observe();
  }

  get killed(): boolean {
    return this.#killed;
  }
  get exitCode(): number | null {
    return this.#exitCode;
  }
  get signalCode(): NodeJS.Signals | null {
    return this.#signalCode;
  }
  /** Resolves when the process has ended or could not be started. */
  get ended(): Promise<void> {
    return this.#ended.promise;
  }

  kill(signal: NodeJS.Signals): boolean {
    if (this.#finished) return false;
    this.#killed = true;
    void this.#ready.then(({ handle }) =>
      this.process.signal({ handle, signal: bareSignal(signal) }, {
        signal: AbortSignal.timeout(10_000),
      })
    ).catch(ignore);
    return true;
  }

  async #observe() {
    let run: PipeResult;
    try {
      run = await this.#ready;
    } catch (cause) {
      this.#finished = true;
      this.#ended.resolve();
      if (this.listenerCount("error")) this.emit("error", failure(cause));
      return;
    }
    const drained = this.#drain(run.stderr);
    let outcome: ProcessWaitResult = {};
    try {
      // The wait has its own signal: stopping the child must still be observed.
      outcome = await this.process.wait?.({ handle: run.handle }, {
        signal: new AbortController().signal,
      }) ?? await drained.then(() => ({}));
    } catch { /* The outcome stays unknown. */ }
    this.#finished = true;
    [this.#exitCode, this.#signalCode] = exitArguments(outcome);
    this.#ended.resolve();
    this.emit("exit", this.#exitCode, this.#signalCode);
  }

  async #drain(stderr: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stderr) {
        this.stderr.add(decoder.decode(chunk, { stream: true }));
      }
    } catch { /* The process closed the stream. */ }
  }
}

function ignore() {}
