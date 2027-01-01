// SPDX-License-Identifier: LGPL-3.0-only
import { boundedInteger } from "./bounds.ts";

export type ProcessExit =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "signaled"; readonly signal: string }
  | {
    readonly kind: "spawn-failed" | "transport-lost";
    readonly reason: string;
  };

export interface ProcessSpawnInput {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly envMode?: "merge" | "replace";
  readonly unsetEnv?: readonly string[];
}

export type ProcessInput = ProcessSpawnInput & {
  readonly stderr?: "pipe" | "discard";
};

export type RunInput = ProcessInput & {
  readonly stdin?: Uint8Array;
  readonly maxBytes?: number;
};

export interface RunResult {
  readonly exit: ProcessExit;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly truncated: boolean;
}

export interface PipedProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array>;
  /** Resolves after the child exits and stdout has drained. */
  readonly exited: Promise<ProcessExit>;
  signal(signal: "TERM" | "KILL" | "INT"): Promise<void>;
  /** TERM, a short grace period for the child's handler, then KILL. */
  close(): Promise<void>;
}

/** Local child processes; relative paths and the default cwd resolve under `root`. */
export interface LocalProcess {
  which(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ readonly path?: string }>;
  env(name: string, signal?: AbortSignal): Promise<{ readonly value?: string }>;
  run(input: RunInput, signal?: AbortSignal): Promise<RunResult>;
  /** The signal owns only launch, not the lifetime of the resulting pipe. */
  pipe(input: ProcessInput, signal?: AbortSignal): Promise<PipedProcess>;
}

function commandOptions(
  input: ProcessSpawnInput,
  root: string,
): Deno.CommandOptions {
  const environment = input.envMode === "replace" ? {} : Deno.env.toObject();
  for (const name of input.unsetEnv ?? []) delete environment[name];
  return {
    args: [...(input.args ?? [])],
    cwd: input.cwd ?? root,
    env: { ...environment, ...input.env },
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
  };
}

function terminate(child: Deno.ChildProcess, signal: Deno.Signal): void {
  try {
    child.kill(signal);
  } catch (error) {
    if (
      !(error instanceof Deno.errors.NotFound) && !(error instanceof TypeError)
    ) throw error;
  }
}

/** Kills a child that leads its own process group, with all it started there. */
function terminateGroup(child: Deno.ChildProcess): void {
  try {
    Deno.kill(-child.pid, "SIGKILL");
  } catch {
    // Without the full run permission only the child itself can be reached.
    terminate(child, "SIGKILL");
  }
}

function processExit(status: Deno.CommandStatus): ProcessExit {
  return status.signal
    ? { kind: "signaled", signal: status.signal }
    : { kind: "exited", code: status.code };
}

function spawnFailure(error: unknown): ProcessExit {
  return {
    kind: "spawn-failed",
    reason: error instanceof Error ? error.message : String(error),
  };
}

function drainable(source: ReadableStream<Uint8Array>) {
  const reader = source.getReader();
  const done = Promise.withResolvers<void>();
  async function cancel(reason?: unknown) {
    try {
      await reader.cancel(reason);
    } finally {
      done.resolve();
    }
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (!next.done) {
          controller.enqueue(next.value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      done.resolve();
    },
    cancel,
  }, { highWaterMark: 0 });
  return { stream, done: done.promise, cancel };
}

function signalName(
  signal: "TERM" | "KILL" | "INT",
): "SIGTERM" | "SIGKILL" | "SIGINT" {
  return `SIG${signal}`;
}

const closeGraceMs = 100;

async function closeChild(child: Deno.ChildProcess): Promise<void> {
  terminate(child, "SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const grace = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), closeGraceMs);
    });
    const exited = await Promise.race([child.status.then(() => true), grace]);
    if (!exited) terminate(child, "SIGKILL");
  } finally {
    clearTimeout(timer);
  }
  await child.status;
}

function piped(child: Deno.ChildProcess, captureStderr: boolean): PipedProcess {
  const stdout = drainable(child.stdout);
  const stderr = captureStderr ? drainable(child.stderr) : undefined;
  const exited = Promise.all([child.status, stdout.done]).then(([status]) =>
    processExit(status)
  );
  let closed: Promise<void> | undefined;
  return {
    stdin: child.stdin,
    stdout: stdout.stream,
    stderr: stderr?.stream,
    exited,
    async signal(signal) {
      await Promise.resolve();
      terminate(child, signalName(signal));
    },
    close() {
      return closed ??= (async () => {
        try {
          await closeChild(child);
        } finally {
          await Promise.all([stdout.cancel(), stderr?.cancel()]);
        }
      })();
    },
  };
}

/** Ends with the stream, or once the signal aborts: a process that left the child's group may keep it open. */
async function* chunksUntil(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function captureBudget(maxBytes: number, signal?: AbortSignal) {
  let remaining = maxBytes;
  let truncated = false;
  async function collect(
    stream: ReadableStream<Uint8Array> | undefined,
  ): Promise<Uint8Array> {
    if (!stream) return new Uint8Array(0);
    const chunks = [];
    let length = 0;
    for await (const chunk of chunksUntil(stream, signal)) {
      const count = Math.min(chunk.length, remaining);
      if (count < chunk.length) truncated = true;
      if (count === 0) continue;
      chunks.push(chunk.slice(0, count));
      length += count;
      remaining -= count;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
  return {
    collect,
    get truncated() {
      return truncated;
    },
  };
}

export function localProcess(root: string): LocalProcess {
  return {
    async which(name, signal) {
      const paths = name.includes("/")
        ? [name.startsWith("/") ? name : `${root}/${name}`]
        : (Deno.env.get("PATH") ?? "").split(":").map((path) =>
          `${path || root}/${name}`
        );
      for (const path of paths) {
        signal?.throwIfAborted();
        try {
          const info = await Deno.stat(path);
          if (info.isFile && ((info.mode ?? 0) & 0o111) !== 0) return { path };
        } catch (error) {
          if (
            !(error instanceof Deno.errors.NotFound) &&
            !(error instanceof Deno.errors.PermissionDenied)
          ) throw error;
        }
      }
      return {};
    },
    env(name, signal) {
      signal?.throwIfAborted();
      return Promise.resolve({ value: Deno.env.get(name) });
    },
    pipe(input, signal) {
      signal?.throwIfAborted();
      const captureStderr = input.stderr !== "discard";
      const child = new Deno.Command(input.command, {
        ...commandOptions(input, root),
        stderr: captureStderr ? "piped" : "null",
      }).spawn();
      return Promise.resolve(piped(child, captureStderr));
    },
    async run(input, signal) {
      signal?.throwIfAborted();
      const max = input.maxBytes ?? 4 * 1024 * 1024;
      boundedInteger(max, "maxBytes");
      const captureStderr = input.stderr !== "discard";
      let child: Deno.ChildProcess;
      try {
        child = new Deno.Command(input.command, {
          ...commandOptions(input, root),
          detached: true,
          stderr: captureStderr ? "piped" : "null",
        }).spawn();
      } catch (error) {
        return {
          exit: spawnFailure(error),
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
          truncated: false,
        };
      }
      const writer = child.stdin.getWriter();
      const abandoned = Promise.withResolvers<void>();
      let grace: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        terminateGroup(child);
        void writer.abort(signal?.reason).catch(() => {});
        // A write in flight ends with the last reader of the pipe. Only one
        // that left the group can still be there, and nothing can recall it.
        grace = setTimeout(() => abandoned.resolve(), closeGraceMs);
      };
      signal?.addEventListener("abort", abort, { once: true });
      const budget = captureBudget(max, signal);
      try {
        const inputClosed = input.stdin
          ? writer.write(input.stdin).then(() => writer.close())
          : writer.close();
        const [status, stdout, stderr] = await Promise.all([
          child.status,
          budget.collect(child.stdout),
          budget.collect(captureStderr ? child.stderr : undefined),
          Promise.race([
            abandoned.promise,
            inputClosed.catch((error) => {
              if (signal?.aborted) return;
              if (!(error instanceof Deno.errors.BrokenPipe)) throw error;
            }),
          ]),
        ]);
        signal?.throwIfAborted();
        return {
          exit: processExit(status),
          stdout,
          stderr,
          truncated: budget.truncated,
        };
      } finally {
        signal?.removeEventListener("abort", abort);
        clearTimeout(grace);
        writer.releaseLock();
        terminate(child, "SIGKILL");
        await child.status;
      }
    },
  };
}
