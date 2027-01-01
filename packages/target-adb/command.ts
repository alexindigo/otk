// SPDX-License-Identifier: LGPL-3.0-only
import type { AdbDeviceConfig } from "./config.ts";

export interface AdbProcess {
  readonly stdin?: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly status: Promise<{ readonly code: number }>;
  kill(signal?: Deno.Signal): void;
}
export type AdbCommandSpawner = (
  binary: string,
  args: readonly string[],
  options: { readonly stdin: "null" | "piped" },
) => AdbProcess;

export function defaultAdbCommandSpawner(
  binary: string,
  args: readonly string[],
  options: { readonly stdin: "null" | "piped" },
): AdbProcess {
  const child = new Deno.Command(binary, {
    args: [...args],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") || "/usr/local/bin:/usr/bin:/bin",
      HOME: Deno.env.get("HOME") ?? "",
    },
    stdin: options.stdin,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  return {
    stdin: options.stdin === "piped" ? child.stdin : undefined,
    stdout: child.stdout,
    stderr: child.stderr,
    status: child.status,
    kill(signal = "SIGTERM") {
      try {
        child.kill(signal);
      } catch { /* Already exited. */ }
    },
  };
}

export function adbArgs(
  config: AdbDeviceConfig,
  args: readonly string[],
  device = true,
): string[] {
  return [
    "-H",
    config.adbHost,
    "-P",
    String(config.adbPort),
    ...(device ? ["-s", config.serial] : []),
    ...args,
  ];
}

/** Bound retained diagnostic/discovery text while draining both child pipes. */
export async function boundedAdbText(
  stream: ReadableStream<Uint8Array>,
  limit = 65536,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value.subarray(0, Math.max(0, limit - size));
      if (chunk.length) chunks.push(chunk);
      size += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(out);
}

/** Abort and iterator cancellation always join the process, escalating if necessary. */
export async function stopAdbProcess(proc: AdbProcess): Promise<void> {
  proc.kill("SIGTERM");
  const timer = setTimeout(() => proc.kill("SIGKILL"), 1000);
  try {
    await proc.status;
  } finally {
    clearTimeout(timer);
  }
}

export function bindAdbAbort(
  proc: AdbProcess,
  signal?: AbortSignal,
): () => void {
  const abort = () => {
    void stopAdbProcess(proc).catch(() => {});
  };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return () => signal?.removeEventListener("abort", abort);
}
