// SPDX-License-Identifier: LGPL-3.0-only
import { encodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import type {
  TargetExecEvent,
  TargetExecInput,
  TargetPullEvent,
  TargetPullInput,
  TargetSyncInput,
  TargetSyncResult,
} from "@otk/target-contract";
import {
  buildHardenedSshArgs,
  buildRemoteExecCommand,
  buildRemotePullCommand,
  buildRemoteSyncScript,
  buildRemoteWindowsExecScript,
  buildRemoteWindowsStdinBootstrapCommand,
  buildRemoteWindowsSyncScript,
  buildSshEnv,
  encodeRemotePosixScript,
  encodeRemotePowerShellScript,
  resolveGuestSubdir,
  SSH_MAX_COMMAND_BYTES,
  type SshPlatform,
} from "./args.ts";
import {
  type KnownHostsLease,
  type KnownHostsStore,
  sharedKnownHostsStore,
} from "./known-hosts.ts";
import { BoundedAsyncQueue } from "./queue.ts";
import {
  createJobNonce,
  type ExitTrailerResult,
  StderrTrailerFilter,
} from "./trailer.ts";

/** Default maximum tar stream size accepted by `sshSync` (256 MiB). */
export const DEFAULT_SYNC_MAX_BYTES = 256 * 1024 * 1024;
/** Fallback grace period before host sends SIGTERM to `ssh` after closing stdin on abort. */
export const DEFAULT_ABORT_GRACE_MS = 5_000;
/** Grace period after SIGTERM before escalating to SIGKILL on an aborted sync child process. */
export const DEFAULT_SYNC_KILL_GRACE_MS = 2_000;
const STDERR_SNIPPET_MAX_BYTES = 2048;

export interface SshProcess {
  readonly stdin?: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly status: Promise<
    { readonly code: number; readonly signal?: string | null }
  >;
  kill(signal?: Deno.Signal): void;
}

export type SshSpawner = (
  args: readonly string[],
  options: {
    readonly stdin: "null" | "piped";
    readonly env: Readonly<Record<string, string>>;
  },
) => SshProcess;

export interface SshTargetConnection {
  readonly host: string;
  readonly sshUser: string;
  readonly workspace: string;
  readonly port?: number;
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
  readonly hostKeyAlias?: string;
  readonly platform?: SshPlatform;
  readonly stateDir?: string;
  readonly targetKey?: string;
}

export interface SshRunOptions {
  readonly knownHostsStore?: KnownHostsStore;
  /** Set false for lifecycle commands that run before a workspace is mounted. */
  readonly prepareWorkspaceTmp?: boolean;
  readonly abortGraceMs?: number;
  readonly maxQueuedChunks?: number;
  readonly maxQueuedBytes?: number;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export function defaultSshSpawner(
  args: readonly string[],
  options: {
    readonly stdin: "null" | "piped";
    readonly env: Readonly<Record<string, string>>;
  },
): SshProcess {
  const child = new Deno.Command("ssh", {
    args: [...args],
    clearEnv: true,
    env: { ...options.env },
    stdin: options.stdin,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  return {
    stdin: options.stdin === "piped" ? child.stdin : undefined,
    stdout: child.stdout,
    stderr: child.stderr,
    status: child.status,
    kill(signal) {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    },
  };
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function resolveHostKeyLease(
  conn: SshTargetConnection,
  options?: SshRunOptions,
): Promise<KnownHostsLease> {
  if (conn.knownHosts) {
    return {
      knownHostsFile: conn.knownHosts,
      hostKeyPolicy: "strict",
      tryCommitEarly: () => Promise.resolve(false),
      commit: () => Promise.resolve(),
      release() {},
    };
  }
  const store = options?.knownHostsStore ??
    (conn.stateDir ? sharedKnownHostsStore(conn.stateDir) : undefined);
  if (store && conn.targetKey) {
    return await store.acquire(conn.targetKey);
  }
  return {
    knownHostsFile: undefined,
    hostKeyPolicy: "accept-new",
    tryCommitEarly: () => Promise.resolve(false),
    commit: () => Promise.resolve(),
    release() {},
  };
}

function appendBoundedSnippet(
  current: Uint8Array,
  incoming: Uint8Array,
  maxBytes: number = STDERR_SNIPPET_MAX_BYTES,
): Uint8Array {
  if (incoming.byteLength === 0 || maxBytes <= 0) return current;
  if (incoming.byteLength >= maxBytes) {
    return incoming.slice(incoming.byteLength - maxBytes);
  }
  const total = current.byteLength + incoming.byteLength;
  if (total <= maxBytes) {
    const out = new Uint8Array(total);
    out.set(current, 0);
    out.set(incoming, current.byteLength);
    return out;
  }
  const drop = total - maxBytes;
  const out = new Uint8Array(maxBytes);
  out.set(current.subarray(drop), 0);
  out.set(incoming, current.byteLength - drop);
  return out;
}

/** Drain a child stderr stream while retaining only the trailing `maxBytes` so
 *  verbose remote errors can never grow process RSS unboundedly. */
export async function readBoundedStderr(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number = STDERR_SNIPPET_MAX_BYTES,
): Promise<string> {
  const reader = stream.getReader();
  let snippet: Uint8Array = new Uint8Array(0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      snippet = appendBoundedSnippet(snippet, value, maxBytes);
    }
  } catch {
    // Stream cancelled or errored during abort/teardown.
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(snippet);
}

/** Terminate an aborted sync child with SIGTERM and escalate to SIGKILL if it
 *  does not exit within `graceMs`, always clearing its timer cleanly. */
export async function terminateSyncProcess(
  proc: SshProcess,
  graceMs: number = DEFAULT_SYNC_KILL_GRACE_MS,
): Promise<void> {
  proc.kill("SIGTERM");
  const effectiveGrace = Math.max(0, graceMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      proc.status.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = undefined;
          proc.kill("SIGKILL");
          resolve();
        }, effectiveGrace);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  await proc.status.catch(() => {});
}

/** Execute a command on a target over hardened OpenSSH with POSIX `set -m`
 *  process-group cancellation, bounded streaming backpressure, and `OTK-EXIT`
 *  nonce trailer parsing separating real exit codes from SSH transport errors. */
export async function* sshExec(
  spawner: SshSpawner,
  conn: SshTargetConnection,
  input: TargetExecInput,
  options: SshRunOptions = {},
): AsyncIterable<TargetExecEvent> {
  if (input.signal?.aborted) {
    yield { t: "error", message: "Command aborted" };
    return;
  }

  const platform = conn.platform ?? "linux";
  let remoteCommand: string;
  let nonce: string;
  let windowsStdinPayload: Uint8Array | undefined;
  if (platform === "windows") {
    nonce = createJobNonce();
    const script = buildRemoteWindowsExecScript(
      conn.workspace,
      input,
      nonce,
      options.prepareWorkspaceTmp,
    );
    const enc = new TextEncoder();
    const scriptBytes = enc.encode(script);
    if (scriptBytes.byteLength >= SSH_MAX_COMMAND_BYTES) {
      throw new Error(
        `Encoded Windows remote script size (${scriptBytes.byteLength} bytes) exceeds ${SSH_MAX_COMMAND_BYTES} byte limit`,
      );
    }
    remoteCommand = buildRemoteWindowsStdinBootstrapCommand();
    windowsStdinPayload = enc.encode(`${encodeBase64(scriptBytes)}\n`);
  } else {
    const built = buildRemoteExecCommand(
      conn.workspace,
      input,
      { platform, prepareWorkspaceTmp: options.prepareWorkspaceTmp },
    );
    remoteCommand = built.command;
    nonce = built.nonce;
  }
  const lease = await resolveHostKeyLease(conn, options);

  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let stdinClosed = false;
  let proc: SshProcess | undefined;
  let finishedNaturally = false;
  const queue = new BoundedAsyncQueue<TargetExecEvent>({
    maxItems: options.maxQueuedChunks,
    maxBytes: options.maxQueuedBytes,
  });

  const closeStdinOnce = () => {
    if (stdinClosed || !proc?.stdin) return;
    stdinClosed = true;
    void proc.stdin.close().catch(() => {});
  };

  const onAbort = () => {
    if (!proc) return;
    if (!proc.stdin || stdinClosed) {
      proc.kill("SIGTERM");
      return;
    }
    closeStdinOnce();
    if (abortTimer === undefined) {
      const graceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
      abortTimer = setTimeout(() => {
        abortTimer = undefined;
        proc?.kill("SIGTERM");
      }, graceMs);
    }
  };

  let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stderrReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pumpsDone: Promise<void> | undefined;
  let stdinWriteDone: Promise<void> | undefined;

  try {
    const args = buildHardenedSshArgs({
      host: conn.host,
      sshUser: conn.sshUser,
      port: conn.port,
      sshKeyPath: conn.sshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyAlias: conn.hostKeyAlias,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: conn.sshKeyPath,
      baseEnv: options.baseEnv,
    });

    proc = spawner(args, { stdin: "piped", env });

    if (windowsStdinPayload && proc.stdin) {
      stdinClosed = true;
      const payload = windowsStdinPayload;
      const stdinStream = proc.stdin;
      stdinWriteDone = (async () => {
        const writer = stdinStream.getWriter();
        try {
          await writer.write(payload);
          await writer.close();
        } catch {
          // Remote ssh may exit before reading stdin (e.g. auth/connect error);
          // stderr pump surfaces the transport failure cleanly.
        } finally {
          writer.releaseLock();
        }
      })();
    }

    if (input.signal?.aborted) {
      onAbort();
    } else {
      input.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const filter = new StderrTrailerFilter(nonce);
    let stderrSnippet: Uint8Array = new Uint8Array(0);
    let committedEarly = false;

    const maybeCommitEarly = async () => {
      if (committedEarly) return;
      committedEarly = true;
      await lease.tryCommitEarly().catch(() => {});
    };

    const pumpStdout = async () => {
      const reader = proc!.stdout.getReader();
      stdoutReader = reader;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength === 0) continue;
          await maybeCommitEarly();
          const accepted = await queue.push(
            { t: "stdout", d: encodeBase64(value) },
            value.byteLength,
          );
          if (!accepted) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } catch {
        // Stream cancelled or errored during abort/shutdown.
      } finally {
        reader.releaseLock();
        stdoutReader = undefined;
      }
    };

    const pumpStderr = async (): Promise<ExitTrailerResult> => {
      const reader = proc!.stderr.getReader();
      stderrReader = reader;
      let result: ExitTrailerResult = { found: false };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength === 0) continue;
          await maybeCommitEarly();
          const safe = filter.push(value);
          if (safe && safe.byteLength > 0) {
            stderrSnippet = appendBoundedSnippet(stderrSnippet, safe);
            const accepted = await queue.push(
              { t: "stderr", d: encodeBase64(safe) },
              safe.byteLength,
            );
            if (!accepted) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
        const flushed = filter.flush();
        result = flushed.trailer;
        if (flushed.remainder && flushed.remainder.byteLength > 0) {
          stderrSnippet = appendBoundedSnippet(
            stderrSnippet,
            flushed.remainder,
          );
          await queue.push(
            { t: "stderr", d: encodeBase64(flushed.remainder) },
            flushed.remainder.byteLength,
          );
        }
      } catch {
        // Stream cancelled or errored during abort/shutdown.
      } finally {
        reader.releaseLock();
        stderrReader = undefined;
      }
      return result;
    };

    const stderrDone = pumpStderr();
    pumpsDone = Promise.all([pumpStdout(), stderrDone]).then(() => {
      closeStdinOnce();
      queue.close();
    });

    while (true) {
      const next = await queue.shift();
      if (next.done) break;
      yield next.value;
    }

    await pumpsDone;
    await stdinWriteDone;
    const trailerResult = await stderrDone;
    const status = await proc.status;
    finishedNaturally = true;
    await lease.commit();

    if (trailerResult.found) {
      yield {
        t: "exit",
        code: trailerResult.code,
        ...(trailerResult.signal ? { signal: trailerResult.signal } : {}),
      };
    } else {
      const detail = new TextDecoder().decode(stderrSnippet).trim();
      const suffix = status.signal
        ? `exit ${status.code}, signal ${status.signal}`
        : `exit ${status.code}`;
      yield {
        t: "error",
        message: detail
          ? `SSH transport failed (${suffix}): ${detail}`
          : `SSH transport failed (${suffix})`,
      };
    }
  } finally {
    if (abortTimer !== undefined) {
      clearTimeout(abortTimer);
      abortTimer = undefined;
    }
    input.signal?.removeEventListener("abort", onAbort);
    queue.close();
    if (!finishedNaturally && proc) {
      closeStdinOnce();
      proc.kill("SIGTERM");
      await Promise.allSettled([
        stdoutReader?.cancel(),
        stderrReader?.cancel(),
        pumpsDone,
        stdinWriteDone,
        proc.status,
      ]);
    }
    await lease.commit().catch(() => {});
    lease.release();
  }
}

/** Stream a tar archive into a staged directory `<workspace>/.otk-sync-<job>`,
 *  enforcing `maxBytes` and atomically publishing into `subdir` while cleaning
 *  up the staging directory on any failure or cancellation. */
export async function sshSync(
  spawner: SshSpawner,
  conn: SshTargetConnection,
  input: TargetSyncInput,
  options: SshRunOptions = {},
): Promise<TargetSyncResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_SYNC_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("sync maxBytes must be a positive integer");
  }
  const platform = conn.platform ?? "linux";
  const destination = resolveGuestSubdir(
    conn.workspace,
    input.subdir,
    platform,
  );
  if (input.signal?.aborted) {
    await input.stream.cancel().catch(() => {});
    throw new Error("Sync aborted");
  }

  const jobID = randomHex(8);
  const remoteCommand = platform === "windows"
    ? encodeRemotePowerShellScript(
      buildRemoteWindowsSyncScript(conn.workspace, destination, jobID),
    )
    : encodeRemotePosixScript(
      buildRemoteSyncScript(conn.workspace, destination, jobID),
      platform,
    );

  const lease = await resolveHostKeyLease(conn, options);
  let proc: SshProcess | undefined;
  const onAbort = () => proc?.kill("SIGTERM");

  try {
    const args = buildHardenedSshArgs({
      host: conn.host,
      sshUser: conn.sshUser,
      port: conn.port,
      sshKeyPath: conn.sshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyAlias: conn.hostKeyAlias,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: conn.sshKeyPath,
      baseEnv: options.baseEnv,
    });
    proc = spawner(args, { stdin: "piped", env });

    if (input.signal?.aborted) {
      proc.kill("SIGTERM");
    } else {
      input.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const stderrPromise = readBoundedStderr(proc.stderr);
    const stdoutPromise = proc.stdout.cancel().catch(() => {});
    const killGraceMs = options.abortGraceMs ?? DEFAULT_SYNC_KILL_GRACE_MS;

    let bytes = 0;
    const writer = proc.stdin!.getWriter();
    const reader = input.stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (bytes + value.byteLength > maxBytes) {
          throw new Error(`sync stream exceeded ${maxBytes} bytes`);
        }
        bytes += value.byteLength;
        await writer.write(value);
      }
      await writer.close();
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      await writer.abort(error).catch(() => {});
      await Promise.allSettled([
        terminateSyncProcess(proc, killGraceMs),
        stderrPromise,
        stdoutPromise,
      ]);
      throw error;
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }

    const [status, stderr] = await Promise.all([
      proc.status,
      stderrPromise,
      stdoutPromise,
    ]);
    await lease.commit();

    if (status.code !== 0) {
      throw new Error(stderr.trim() || `sync failed with exit ${status.code}`);
    }
    return { bytes, destination };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    await lease.commit().catch(() => {});
    lease.release();
  }
}

/** Stream a remote file over hardened OpenSSH, emitting framed `{ t: "data", d }`
 *  chunks followed by a verified `{ t: "end", sha256, size }` event. */
export async function* sshPull(
  spawner: SshSpawner,
  conn: SshTargetConnection,
  input: TargetPullInput,
  options: SshRunOptions = {},
): AsyncIterable<TargetPullEvent> {
  if (input.signal?.aborted) {
    yield { t: "error", message: "Pull aborted" };
    return;
  }

  const platform = conn.platform ?? "linux";
  const remoteCommand = buildRemotePullCommand(input.path, platform);
  const lease = await resolveHostKeyLease(conn, options);

  let proc: SshProcess | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stderrPromise: Promise<string> | undefined;
  let finishedNaturally = false;
  const onAbort = () => proc?.kill("SIGTERM");

  try {
    const args = buildHardenedSshArgs({
      host: conn.host,
      sshUser: conn.sshUser,
      port: conn.port,
      sshKeyPath: conn.sshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyAlias: conn.hostKeyAlias,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: conn.sshKeyPath,
      baseEnv: options.baseEnv,
    });

    proc = spawner(args, { stdin: "null", env });
    if (input.signal?.aborted) {
      proc.kill("SIGTERM");
    } else {
      input.signal?.addEventListener("abort", onAbort, { once: true });
    }

    stderrPromise = new Response(proc.stderr).text().catch(() => "");
    const hash = createHash("sha256");
    let size = 0;
    let committedEarly = false;
    reader = proc.stdout.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      if (!committedEarly) {
        committedEarly = true;
        await lease.tryCommitEarly().catch(() => {});
      }
      hash.update(value);
      size += value.byteLength;
      yield { t: "data", d: encodeBase64(value) };
    }

    const [status, stderr] = await Promise.all([proc.status, stderrPromise]);
    finishedNaturally = true;
    await lease.commit();

    if (input.signal?.aborted) {
      yield { t: "error", message: "Pull aborted" };
      return;
    }
    if (status.code !== 0) {
      yield {
        t: "error",
        message: stderr.trim() || `pull failed with exit ${status.code}`,
      };
      return;
    }
    yield { t: "end", sha256: hash.digest("hex"), size };
  } finally {
    if (!finishedNaturally && proc) {
      proc.kill("SIGTERM");
      await Promise.allSettled([
        reader?.cancel(),
        stderrPromise,
        proc.status,
      ]);
    }
    reader?.releaseLock();
    input.signal?.removeEventListener("abort", onAbort);
    await lease.commit().catch(() => {});
    lease.release();
  }
}
