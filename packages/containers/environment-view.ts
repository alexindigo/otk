// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  ContractFailure,
  EnvironmentView,
  Files,
  PipeInput,
  Process,
  ProcessInput,
  ProcessWaitResult,
} from "@otk/contract";
import { ignoredFiles, raceAbort } from "@otk/harness";
import { isAbsolute, relative, resolve, SEPARATOR } from "@std/path";
import { type PodmanRunner, runPodman, spawnPodman } from "./podman.ts";
import {
  encodeInitFrame,
  processLauncher,
  processSignaller,
} from "./process-launcher.ts";

export interface ContainerStart {
  readonly container: string;
  readonly epoch: number;
}

type Exec = {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  status: Promise<Deno.CommandStatus>;
};

type Runner = {
  run: PodmanRunner;
  spawn(
    args: readonly string[],
    options: Pick<Deno.CommandOptions, "stdin" | "stderr">,
  ): Exec;
};

function rejected(code: string, text: string): ContractFailure {
  return { outcome: "rejected", code, text };
}

function notOwned(): ContractFailure {
  return rejected("not-owned", "This process is not owned by this instance");
}

function stale(): ContractFailure {
  return unavailable("stale-epoch", "This container has restarted");
}

function unavailable(code: string, text: string): ContractFailure {
  return { outcome: "unavailable", code, text };
}

function execArgs(
  container: string,
  argv: readonly string[],
  interactive = true,
): string[] {
  return [
    "exec",
    ...(interactive ? ["-i"] : []),
    "--detach-keys=",
    container,
    ...argv,
  ];
}

export function signalArgs(
  container: string,
  pgid: number,
  signal: string,
): string[] {
  if (!Number.isInteger(pgid) || pgid <= 0 || pgid > 0x7fffffff) {
    throw rejected("process-signal", "Invalid process group");
  }
  if (!["TERM", "KILL", "INT", "HUP"].includes(signal)) {
    throw rejected("process-signal", "Invalid process signal");
  }
  return execArgs(container, [
    "python3",
    "-c",
    processSignaller,
    `${pgid}`,
    signal,
  ], false);
}

/** Separate the launcher PID line without decoding any application bytes. */
export async function launcherReady(stderr: ReadableStream<Uint8Array>) {
  const reader = stderr.getReader();
  const prefix: number[] = [];
  try {
    while (prefix.length <= 22) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = value.indexOf(10);
      for (const byte of value.subarray(0, end < 0 ? value.length : end)) {
        if (prefix.length > 22) break;
        prefix.push(byte);
      }
      if (end < 0) continue;
      const match = /^otk-process ([1-9][0-9]{0,9})$/.exec(
        new TextDecoder().decode(new Uint8Array(prefix)),
      );
      const pgid = Number(match?.[1]);
      if (!match || pgid <= 1 || pgid > 0x7fffffff) break;
      let rest = value.subarray(end + 1);
      return {
        pgid,
        stderr: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (rest.length) {
              controller.enqueue(rest);
              rest = new Uint8Array();
              return;
            }
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    }
  } catch (error) {
    void reader.cancel().catch(ignoreClosed);
    throw error;
  }
  void reader.cancel().catch(ignoreClosed);
  throw unavailable("launch-failed", "Cannot start the container process");
}

function ignoreClosed(): void {
  // An exec that already exited has no stdin or process group to close.
}

/** Close stdin, then give the attached process five seconds after TERM. */
export async function abortAttachedProcess(
  close: () => Promise<void>,
  send: (signal: "TERM" | "KILL") => Promise<void>,
  exited: Promise<unknown>,
  wait = waitForExecExit,
): Promise<void> {
  // A queued write can block close until the child has been terminated.
  void close().catch(ignoreClosed);
  await send("TERM");
  if (!await wait(exited, 5_000)) await send("KILL");
}

function waitForExecExit(
  exited: Promise<unknown>,
  grace: number,
): Promise<boolean> {
  return new Promise(function wait(resolve) {
    const timer = setTimeout(resolve, grace, false);
    function finish() {
      clearTimeout(timer);
      resolve(true);
    }
    void exited.then(finish, finish);
  });
}

/** Podman ends with 125 for its own errors, and with 255 (its -1) when it could
 * not attach to the process or read its exit code. */
const podmanFailureCodes: readonly number[] = [125, 255];

/** Podman passes on the exit code of the process. When Podman itself failed or
 * was killed, or its status could not be read, nothing is known about the
 * process. A process that really ends with one of Podman's own failure codes
 * cannot be told apart from that, so it is reported as unknown too.
 */
export function processOutcome(
  status?: Pick<Deno.CommandStatus, "code" | "signal">,
): ProcessWaitResult {
  if (!status || status.signal || podmanFailureCodes.includes(status.code)) {
    return {};
  }
  return { code: status.code };
}

type FileBind = { path: string; local: string };

/** Resolve only the mount visible at this place path, including nested binds. */
async function mountedLocalPath(
  binds: readonly FileBind[],
  path: string,
): Promise<string> {
  const outside = unavailable(
    "files.not-local",
    "This path is not mapped locally",
  );
  if (!isAbsolute(path)) throw outside;
  const target = resolve(path);
  const choices = binds.filter(function contains(bind) {
    return containedPath(relative(bind.path, target));
  });
  const bind = choices.sort((a, b) => b.path.length - a.path.length)[0];
  if (bind === undefined) throw outside;
  const root = await Deno.realPath(bind.local);
  const local = await Deno.realPath(resolve(root, relative(bind.path, target)));
  if (!containedPath(relative(root, local))) throw outside;
  return local;
}

function containedPath(path: string): boolean {
  return path !== ".." && !path.startsWith(`..${SEPARATOR}`) &&
    !isAbsolute(path);
}

function containerFiles(
  binds: readonly FileBind[],
  active: (call: Call) => void,
): Files {
  const local: Files["local"] = async ({ path }, call) => {
    active(call);
    const resolved = await mountedLocalPath(binds, path);
    active(call);
    return { path: resolved };
  };
  return {
    local,
    shared(_input, call) {
      active(call);
      return Promise.resolve({});
    },
    async ignored({ path, entries }, call) {
      const resolved = await local({ path }, call);
      const ignored = await ignoredFiles(resolved.path, entries, call.signal);
      active(call);
      return { ignored: [...ignored] };
    },
  };
}

export function containerEnvironmentView({
  profile,
  status,
  instance = profile.key,
  fileBinds,
  runner = { run: runPodman, spawn: spawnPodman },
}: {
  profile: { key: string; home: string };
  instance?: string;
  status(): ContainerStart | undefined;
  runner?: Runner;
  fileBinds?: readonly FileBind[];
}): EnvironmentView {
  const start = status();
  if (!start) throw stale();
  const { container, epoch } = start;
  const scope = `${instance}:`;
  type Observed = {
    outcome: Promise<ProcessWaitResult>;
    output?: { stdout: Exec["stdout"]; stderr: Exec["stderr"] };
  };
  type Attached = {
    send(name: string): Promise<void>;
    observed: Observed;
  };
  const live = new Map<string, Attached>();
  const finished = new Map<string, Observed>();

  function current(): boolean {
    const now = status();
    return now?.epoch === epoch && now.container === container;
  }

  function active(call: Call): void {
    call.signal.throwIfAborted();
    if (!current()) throw stale();
  }

  function unsupported(_input: unknown, call: Call): Promise<never> {
    return Promise.resolve().then(function rejectUnsupported() {
      active(call);
      // Detached spawn and adoption belong to the later container runtime.
      throw rejected("unsupported", "Not supported in this container yet");
    });
  }

  async function readValue(
    args: string[],
    call: Call,
    notFound = 1,
  ): Promise<string | undefined> {
    active(call);
    const result = await runner.run(execArgs(container, args), {
      signal: call.signal,
    });
    active(call);
    if (result.code === 1 || result.code === notFound) return undefined;
    if (result.code !== 0) {
      throw unavailable(
        "process-lookup",
        "Cannot read the container environment",
      );
    }
    return result.stdout.replace(/\n$/, "");
  }

  async function which({ name }: { name: string }, call: Call) {
    const path = await readValue(
      ["sh", "-c", 'command -v "$1"', "sh", name],
      call,
      127, // Debian's dash returns 127 for an unresolved command name.
    );
    return path ? { path } : {};
  }

  async function env({ name }: { name: string }, call: Call) {
    const value = await readValue(["printenv", "--", name], call);
    return value === undefined ? {} : { value };
  }

  async function attach(input: PipeInput, call: Call, exposeOutput: boolean) {
    active(call);
    const frame = encodeInitFrame(input);
    if (!(await which({ name: "python3" }, call)).path) {
      throw unavailable(
        "dependency-missing",
        "python3 is needed in this container",
      );
    }
    active(call);
    const child = runner.spawn(
      execArgs(container, ["python3", "-c", processLauncher]),
      { stdin: "piped", stderr: "piped" },
    );
    const writer = child.stdin.getWriter();
    const readiness = launcherReady(child.stderr);
    const handle = `${scope}${epoch}:${crypto.randomUUID()}`;
    let closing: Promise<void> | undefined;
    let aborting: Promise<void> | undefined;
    let ended = false;
    let attached: Attached | undefined;
    function exited(status?: Deno.CommandStatus) {
      ended = true;
      call.signal.removeEventListener("abort", abort);
      live.delete(handle);
      if (current() && attached) finished.set(handle, attached.observed);
      return processOutcome(status);
    }
    const exit = child.status.then(exited, function unreadable() {
      return exited();
    });
    function close(): Promise<void> {
      return closing ??= writer.close();
    }
    async function send(name: string) {
      const { pgid } = await readiness;
      const args = signalArgs(container, pgid, name);
      if (ended || !current()) return;
      const result = await runner.run(args, {
        signal: AbortSignal.timeout(5_000),
      });
      if (result.code !== 0 && !ended && current()) {
        throw unavailable(
          "process-signal",
          "Cannot signal the container process",
        );
      }
    }
    function abort() {
      return aborting ??= abortAttachedProcess(close, send, exit).catch(
        ignoreClosed,
      );
    }
    call.signal.addEventListener("abort", abort, { once: true });
    if (call.signal.aborted) abort();
    try {
      const [, { stderr }] = await Promise.all([
        writer.write(frame),
        readiness,
      ]);
      active(call);
      const output = { stdout: child.stdout, stderr };
      attached = {
        send,
        observed: { outcome: exit, output: exposeOutput ? output : undefined },
      };
      if (ended) finished.set(handle, attached.observed);
      else live.set(handle, attached);
      const stdin = new WritableStream<Uint8Array>({
        write(bytes) {
          return writer.write(bytes);
        },
        close,
        abort,
      });
      return { handle, ...output, stdin };
    } catch (error) {
      call.signal.removeEventListener("abort", abort);
      abort();
      void child.stdout.cancel().catch(ignoreClosed);
      void readiness.then(function drainFailure({ stderr }) {
        return stderr.cancel();
      }).catch(ignoreClosed);
      throw error;
    }
  }

  function pipe(input: PipeInput, call: Call) {
    return attach(input, call, false);
  }

  async function run({ stdin, ...input }: ProcessInput, call: Call) {
    const attached = await attach(input, call, true);
    const writer = attached.stdin.getWriter();
    async function deliver() {
      if (stdin) await writer.write(stdin);
      await writer.close();
    }
    void deliver().catch(ignoreClosed);
    return { handle: attached.handle };
  }

  /** The owned process behind a handle, running or ended. */
  function checkHandle(handle: string): Observed {
    if (handle.startsWith(scope) && !handle.startsWith(`${scope}${epoch}:`)) {
      throw stale();
    }
    const observed = live.get(handle)?.observed ?? finished.get(handle);
    if (!observed) throw notOwned();
    return observed;
  }

  function state({ handle }: { handle: string }, call: Call) {
    return Promise.resolve().then(function readState() {
      call.signal.throwIfAborted();
      if (
        !current() ||
        (handle.startsWith(scope) && !handle.startsWith(`${scope}${epoch}:`))
      ) {
        return { state: "stale" } as const;
      }
      checkHandle(handle);
      return { state: live.has(handle) ? "running" : "exited" } as const;
    });
  }

  async function wait({ handle }: { handle: string }, call: Call) {
    active(call);
    return await raceAbort(checkHandle(handle).outcome, call.signal);
  }

  async function signal(
    { handle, signal }: { handle: string; signal: string },
    call: Call,
  ) {
    active(call);
    checkHandle(handle);
    const attached = live.get(handle);
    if (attached) await attached.send(signal);
    return {};
  }

  function output({ handle }: { handle: string }, call: Call) {
    return Promise.resolve().then(function readOutput() {
      active(call);
      const streams = checkHandle(handle).output;
      if (!streams) {
        throw rejected("unsupported", "Use the streams returned by pipe");
      }
      return streams;
    });
  }

  function owned(_input: Record<never, never>, call: Call) {
    return Promise.resolve().then(function readOwned() {
      active(call);
      return { items: [...live.keys()] };
    });
  }

  const process: Process = {
    pipe,
    run,
    which,
    env,
    state,
    wait,
    signal,
    output,
    owned,
    spawn: unsupported,
    adopt: unsupported,
  };
  return {
    id: profile.key,
    epoch,
    facets: {
      home: { path: profile.home },
      process,
      ...(fileBinds && { files: containerFiles(fileBinds, active) }),
    },
  };
}
