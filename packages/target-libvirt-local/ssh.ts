// SPDX-License-Identifier: LGPL-3.0-only
import { encodeBase64 } from "@std/encoding/base64";
import { isAbsolute, join, normalize, relative } from "@std/path";
import { createHash } from "node:crypto";
import type {
  TargetExecEvent,
  TargetExecInput,
  TargetPullEvent,
  TargetPullInput,
  TargetSyncInput,
  TargetSyncResult,
} from "@otk/target-contract";
import type { LibvirtTargetConfig } from "./config.ts";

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

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function resolveGuestSubdir(
  workspace: string,
  subdir?: string,
): string {
  if (!subdir) return workspace;
  if (isAbsolute(subdir)) {
    throw new Error("sync subdir must be relative to the target workspace");
  }
  const resolved = normalize(join(workspace, subdir));
  const rel = relative(workspace, resolved);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("sync subdir escapes the target workspace");
  }
  return resolved;
}

export function buildSshArgs(
  config: LibvirtTargetConfig,
  host: string,
  remoteCommand: string,
): string[] {
  const args = [
    "-F",
    "/dev/null",
    "-T",
    "-x",
    "-o",
    "BatchMode=yes",
  ];
  if (config.sshKeyPath) {
    args.push("-o", "IdentitiesOnly=yes", "-i", config.sshKeyPath);
  }
  if (config.knownHosts) {
    args.push(
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${config.knownHosts}`,
    );
  } else {
    args.push("-o", "StrictHostKeyChecking=accept-new");
  }
  if (config.port !== undefined && config.port !== 22) {
    args.push("-p", String(config.port));
  }
  args.push("-l", config.sshUser, "--", host, remoteCommand);
  return args;
}

export function buildRemoteExecCommand(
  workspace: string,
  input: Pick<TargetExecInput, "argv" | "cwd" | "env">,
): string {
  const tmpDir = `${workspace}/tmp`;
  const parts: string[] = [
    `mkdir -p ${shellQuote(tmpDir)}`,
    `export TMPDIR=${shellQuote(tmpDir)}`,
  ];
  if (input.env) {
    for (const [key, value] of Object.entries(input.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      parts.push(`export ${key}=${shellQuote(value)}`);
    }
  }
  if (input.cwd) {
    parts.push(`cd ${shellQuote(input.cwd)}`);
  }
  parts.push(`exec ${input.argv.map(shellQuote).join(" ")}`);
  return `/bin/sh -c ${shellQuote(parts.join(" && "))}`;
}

function sshEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
  };
  const home = Deno.env.get("HOME");
  if (home) env.HOME = home;
  const agent = Deno.env.get("SSH_AUTH_SOCK");
  if (agent) env.SSH_AUTH_SOCK = agent;
  return env;
}

export async function* sshExec(
  spawner: SshSpawner,
  config: LibvirtTargetConfig,
  host: string,
  input: TargetExecInput,
): AsyncIterable<TargetExecEvent> {
  const remote = buildRemoteExecCommand(config.workspace, input);
  const args = buildSshArgs(config, host, remote);
  const proc = spawner(args, { stdin: "null", env: sshEnv() });

  const onAbort = () => proc.kill("SIGTERM");
  if (input.signal?.aborted) proc.kill("SIGTERM");
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const queue: TargetExecEvent[] = [];
  let notify: (() => void) | undefined;
  let openStreams = 2;

  const push = (event: TargetExecEvent) => {
    queue.push(event);
    const wake = notify;
    notify = undefined;
    wake?.();
  };

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    kind: "stdout" | "stderr",
  ) => {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > 0) {
          push({ t: kind, d: encodeBase64(value) });
        }
      }
    } finally {
      reader.releaseLock();
      openStreams--;
      const wake = notify;
      notify = undefined;
      wake?.();
    }
  };

  const stdoutDone = pump(proc.stdout, "stdout");
  const stderrDone = pump(proc.stderr, "stderr");

  try {
    while (openStreams > 0 || queue.length > 0) {
      while (queue.length > 0) {
        yield queue.shift()!;
      }
      if (openStreams > 0) {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    }
    await Promise.all([stdoutDone, stderrDone]);
    const status = await proc.status;
    yield {
      t: "exit",
      code: status.code,
      ...(status.signal ? { signal: status.signal } : {}),
    };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    if (input.signal?.aborted) proc.kill("SIGTERM");
  }
}

export async function sshSync(
  spawner: SshSpawner,
  config: LibvirtTargetConfig,
  host: string,
  input: TargetSyncInput,
): Promise<TargetSyncResult> {
  const destination = resolveGuestSubdir(config.workspace, input.subdir);
  const tmpDir = `${config.workspace}/tmp`;
  const remote = `/bin/sh -c ${
    shellQuote(
      `mkdir -p ${shellQuote(destination)} ${shellQuote(tmpDir)} && TMPDIR=${
        shellQuote(tmpDir)
      } tar -xf - -C ${shellQuote(destination)}`,
    )
  }`;
  const proc = spawner(buildSshArgs(config, host, remote), {
    stdin: "piped",
    env: sshEnv(),
  });
  const onAbort = () => proc.kill("SIGTERM");
  if (input.signal?.aborted) proc.kill("SIGTERM");
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const stderrPromise = new Response(proc.stderr).text();
  const stdoutPromise = proc.stdout.cancel().catch(() => {});
  let bytes = 0;
  try {
    const writer = proc.stdin!.getWriter();
    const reader = input.stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (input.maxBytes !== undefined && bytes > input.maxBytes) {
          throw new Error(`sync stream exceeded ${input.maxBytes} bytes`);
        }
        await writer.write(value);
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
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
    if (status.code !== 0) {
      throw new Error(stderr.trim() || `sync failed with exit ${status.code}`);
    }
    return { bytes, destination };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }
}

export async function* sshPull(
  spawner: SshSpawner,
  config: LibvirtTargetConfig,
  host: string,
  input: TargetPullInput,
): AsyncIterable<TargetPullEvent> {
  const remote = `/bin/sh -c ${shellQuote(`cat -- ${shellQuote(input.path)}`)}`;
  const proc = spawner(buildSshArgs(config, host, remote), {
    stdin: "null",
    env: sshEnv(),
  });
  const onAbort = () => proc.kill("SIGTERM");
  if (input.signal?.aborted) proc.kill("SIGTERM");
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  const stderrPromise = new Response(proc.stderr).text();
  const hash = createHash("sha256");
  let size = 0;
  const reader = proc.stdout.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        hash.update(value);
        size += value.byteLength;
        yield { t: "data", d: encodeBase64(value) };
      }
    }
    const [status, stderr] = await Promise.all([proc.status, stderrPromise]);
    if (status.code !== 0) {
      yield {
        t: "error",
        message: stderr.trim() || `pull failed with exit ${status.code}`,
      };
      return;
    }
    yield { t: "end", sha256: hash.digest("hex"), size };
  } finally {
    reader.releaseLock();
    input.signal?.removeEventListener("abort", onAbort);
  }
}
