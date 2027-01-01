// SPDX-License-Identifier: LGPL-3.0-only
import { encodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import {
  type TargetDiscoverOptions,
  TargetError,
  type TargetExecEvent,
  type TargetExecInput,
  type TargetPreset,
  type TargetProvider,
  type TargetPullEvent,
  type TargetPullInput,
  type TargetRecord,
  type TargetStatus,
  type TargetSyncInput,
  type TargetSyncResult,
} from "@otk/target-contract";
import {
  adbArgs,
  type AdbCommandSpawner,
  type AdbProcess,
  bindAdbAbort,
  boundedAdbText,
  defaultAdbCommandSpawner,
  stopAdbProcess,
} from "./command.ts";
import {
  ADB_DEVICE_DESCRIPTOR,
  type AdbDeviceConfig,
  invalidAdb,
  publicAdbDeviceConfig,
  resolveAdbPath,
  validateAdbDeviceConfig,
} from "./config.ts";
import { discoverAdbDevices, readAdbDevices } from "./discover.ts";
import { validateAdbTar } from "./tar.ts";

export function quoteAdbShell(value: string): string {
  if (value.includes("\0")) invalidAdb("NUL in command");
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function encodeAdbScript(script: string): string {
  return `eval "$(printf %s ${
    encodeBase64(new TextEncoder().encode(script))
  } | base64 -d)"`;
}

/** Resolve symlinks on-device too; lexical containment alone is not enough. */
export function adbWorkspaceGuard(
  config: AdbDeviceConfig,
  path: string,
): string {
  return `root=${quoteAdbShell(config.workspace)}
mkdir -p "$root" || exit 1
rootreal=$(realpath "$root") || exit 1
case "$rootreal" in /tmp|/tmp/*) exit 1;; esac
dest=${quoteAdbShell(path)}
destreal=$(realpath "$dest") || exit 1
case "$destreal" in "$rootreal"|"$rootreal"/*) ;; *) exit 1;; esac
`;
}

export function buildAdbExecScript(
  config: AdbDeviceConfig,
  input: TargetExecInput,
  nonce: string,
): string {
  if (!input.argv.length) invalidAdb("exec requires argv");
  const cwd = resolveAdbPath(config.workspace, input.cwd);
  const env = Object.entries(input.env ?? {}).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === "TMPDIR") {
      invalidAdb("Invalid exec environment key");
    }
    return `export ${key}=${quoteAdbShell(value)}`;
  }).join("\n");
  return `(
${adbWorkspaceGuard(config, config.workspace)}
${adbWorkspaceDirectory(config, config.workspace + "/tmp")}
export TMPDIR="$destreal"
${adbWorkspaceGuard(config, cwd)}
cd "$destreal" || exit 1
${env}
${input.argv.map(quoteAdbShell).join(" ")}
)
rc=$?
printf '\\nOTK-EXIT:${nonce}:%s:\\n' "$rc" >&2
exit 0
`;
}

export function stripAdbExitTrailer(
  tail: Uint8Array,
  nonce: string,
): { bytes: Uint8Array; code?: number } {
  const marker = new TextEncoder().encode(`\nOTK-EXIT:${nonce}:`);
  for (let i = tail.length - marker.length; i >= 0; i--) {
    if (!marker.every((b, n) => tail[i + n] === b)) continue;
    const match = /^(\d{1,3}):\r?\n$/.exec(
      new TextDecoder().decode(tail.subarray(i + marker.length)),
    );
    if (match && Number(match[1]) <= 255) {
      return { bytes: tail.slice(0, i), code: Number(match[1]) };
    }
  }
  return { bytes: tail };
}

/** One outstanding read per pipe: bounded buffering with consumer backpressure. */
async function* adbOutput(
  proc: AdbProcess,
): AsyncIterable<{ t: "stdout" | "stderr"; bytes: Uint8Array }> {
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  const pending = new Map<
    number,
    Promise<{ index: number; next: ReadableStreamReadResult<Uint8Array> }>
  >();
  function read(index: number) {
    pending.set(index, readers[index].read().then((next) => ({ index, next })));
  }
  readers.forEach((_, index) => read(index));
  try {
    while (pending.size) {
      const { index, next } = await Promise.race(pending.values());
      pending.delete(index);
      if (next.done) continue;
      yield { t: index === 0 ? "stdout" : "stderr", bytes: next.value };
      read(index);
    }
  } finally {
    await Promise.allSettled(readers.map((r) => r.cancel()));
    await Promise.allSettled(pending.values());
    readers.forEach((r) => r.releaseLock());
  }
}

export function buildAdbSyncScript(
  config: AdbDeviceConfig,
  destination: string,
  job: string,
): string {
  return `${adbWorkspaceGuard(config, config.workspace)}
stage="$rootreal"/${quoteAdbShell(`.otk-sync-${job}`)}
mkdir "$stage" || exit 1
trap 'rm -rf "$stage"' EXIT HUP INT TERM
/system/bin/tar -xf - -C "$stage" || exit 1
${adbWorkspaceDirectory(config, destination)}
# Reject pre-existing symlinks in the destination before merging the staged tree.
test -z "$(find "$destreal" -type l -print -quit)" || exit 1
cp -R "$stage/." "$destreal/" || exit 1
`;
}

/** Walk from the checked canonical root; reject links before creating descendants. */
export function adbWorkspaceDirectory(
  config: AdbDeviceConfig,
  path: string,
): string {
  const destination = resolveAdbPath(config.workspace, path);
  const parts = destination.slice(config.workspace.length).split("/").filter(
    Boolean,
  );
  return `destreal="$rootreal"\n` +
    parts.map((part) =>
      `next="$destreal"/${quoteAdbShell(part)}
test ! -L "$next" || exit 1
mkdir -p "$next" || exit 1
destreal=$(realpath "$next") || exit 1
case "$destreal" in "$rootreal"/*) ;; *) exit 1;; esac
`
    ).join("");
}

export class AdbDeviceProvider implements TargetProvider {
  readonly kind = "adb-device";
  readonly descriptor = ADB_DEVICE_DESCRIPTOR;
  readonly #spawn: AdbCommandSpawner;
  constructor(ports: { readonly spawn?: AdbCommandSpawner } = {}) {
    this.#spawn = ports.spawn ?? defaultAdbCommandSpawner;
  }
  discover(options?: TargetDiscoverOptions): Promise<readonly TargetPreset[]> {
    return discoverAdbDevices(this.#spawn, options);
  }
  validateConfig(
    config: Readonly<Record<string, unknown>>,
    options?: { readonly mode?: string },
  ): Promise<AdbDeviceConfig> {
    if (options?.mode && options.mode !== "static") {
      invalidAdb("ADB devices only support static mode");
    }
    return Promise.resolve(validateAdbDeviceConfig(config));
  }
  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicAdbDeviceConfig(config);
  }
  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    return validateAdbDeviceConfig(config).workspace;
  }

  async status(
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<TargetStatus> {
    const config = validateAdbDeviceConfig(target.config);
    try {
      const device = (await readAdbDevices(this.#spawn, config, signal)).find((
        d,
      ) => d.serial === config.serial);
      return {
        id: target.id,
        workspace: config.workspace,
        address: config.serial,
        state: device?.state === "device"
          ? "running"
          : !device || device.state === "offline"
          ? "stopped"
          : "error",
        detail: device?.state === "unauthorized"
          ? "Approve USB debugging on phone"
          : device?.state ?? "Device disconnected",
      };
    } catch {
      signal?.throwIfAborted();
      return {
        id: target.id,
        workspace: config.workspace,
        state: "error",
        detail: "ADB server unavailable",
      };
    }
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    input.signal?.throwIfAborted();
    const config = validateAdbDeviceConfig(target.config);
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const script = buildAdbExecScript(config, input, nonce);
    const proc = this.#spawn(
      config.adbBinary,
      adbArgs(config, ["shell", "-T", encodeAdbScript(script)]),
      { stdin: "null" },
    );
    const unbind = bindAdbAbort(proc, input.signal);
    let tail: Uint8Array = new Uint8Array();
    try {
      for await (const chunk of adbOutput(proc)) {
        if (chunk.t === "stdout") {
          yield { t: "stdout", d: encodeBase64(chunk.bytes) };
        } else {
          const joined = new Uint8Array(tail.length + chunk.bytes.length);
          joined.set(tail);
          joined.set(chunk.bytes, tail.length);
          const cut = Math.max(0, joined.length - 128);
          if (cut) {
            yield { t: "stderr", d: encodeBase64(joined.subarray(0, cut)) };
          }
          tail = joined.slice(cut);
        }
      }
      const status = await proc.status;
      const stripped = stripAdbExitTrailer(tail, nonce);
      if (stripped.bytes.length) {
        yield { t: "stderr", d: encodeBase64(stripped.bytes) };
      }
      if (input.signal?.aborted) {
        yield { t: "error", code: "cancelled", message: "Command aborted" };
      } else if (stripped.code === undefined || status.code !== 0) {
        yield { t: "error", message: "ADB transport failed" };
      } else yield { t: "exit", code: stripped.code };
    } finally {
      unbind();
      await stopAdbProcess(proc);
    }
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    input.signal?.throwIfAborted();
    const config = validateAdbDeviceConfig(target.config);
    const destination = resolveAdbPath(config.workspace, input.subdir);
    const maxBytes = input.maxBytes ?? 256 * 1024 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      invalidAdb("Invalid sync maxBytes");
    }
    const script = buildAdbSyncScript(config, destination, crypto.randomUUID());
    const proc = this.#spawn(
      config.adbBinary,
      adbArgs(config, [
        "shell",
        "-T",
        encodeAdbScript(script),
      ]),
      { stdin: "piped" },
    );
    const unbind = bindAdbAbort(proc, input.signal);
    let bytes = 0;
    const stderr = boundedAdbText(proc.stderr);
    const stdout = boundedAdbText(proc.stdout);
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          throw new TargetError(
            "payload_too_large",
            "Sync payload exceeds limit",
            { status: 413 },
          );
        }
        controller.enqueue(chunk);
      },
    });
    try {
      await input.stream.pipeThrough(limiter).pipeThrough(validateAdbTar())
        .pipeTo(proc.stdin!, { signal: input.signal });
      const [status] = await Promise.all([proc.status, stderr, stdout]);
      input.signal?.throwIfAborted();
      if (status.code !== 0) throw new Error("ADB sync failed");
      return { bytes, destination };
    } finally {
      unbind();
      await stopAdbProcess(proc);
      await Promise.allSettled([stderr, stdout]);
    }
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    input.signal?.throwIfAborted();
    const config = validateAdbDeviceConfig(target.config);
    const path = resolveAdbPath(config.workspace, input.path);
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const script = `(
${adbWorkspaceGuard(config, path)}
/system/bin/cat -- "$destreal"
)
rc=$?
printf '\\nOTK-EXIT:${nonce}:%s:\\n' "$rc"
`;
    const proc = this.#spawn(
      config.adbBinary,
      adbArgs(config, [
        "exec-out",
        "/system/bin/sh",
        "-c",
        encodeAdbScript(script),
      ]),
      { stdin: "null" },
    );
    const unbind = bindAdbAbort(proc, input.signal);
    const stderr = boundedAdbText(proc.stderr);
    const reader = proc.stdout.getReader();
    const hash = createHash("sha256");
    let size = 0;
    let tail: Uint8Array = new Uint8Array();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const joined = new Uint8Array(tail.length + next.value.length);
        joined.set(tail);
        joined.set(next.value, tail.length);
        const cut = Math.max(0, joined.length - 128);
        if (cut) {
          const bytes = joined.subarray(0, cut);
          hash.update(bytes);
          size += bytes.length;
          yield { t: "data", d: encodeBase64(bytes) };
        }
        tail = joined.slice(cut);
      }
      const [status] = await Promise.all([proc.status, stderr]);
      const stripped = stripAdbExitTrailer(tail, nonce);
      if (input.signal?.aborted) {
        yield { t: "error", code: "cancelled", message: "Pull aborted" };
      } else if (status.code !== 0 || stripped.code !== 0) {
        yield { t: "error", message: "ADB pull failed" };
      } else {
        if (stripped.bytes.length) {
          hash.update(stripped.bytes);
          size += stripped.bytes.length;
          yield { t: "data", d: encodeBase64(stripped.bytes) };
        }
        yield { t: "end", sha256: hash.digest("hex"), size };
      }
    } finally {
      unbind();
      await stopAdbProcess(proc);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      await stderr.catch(() => {});
    }
  }
}

export function createAdbDeviceProvider(
  ports?: { readonly spawn?: AdbCommandSpawner },
): AdbDeviceProvider {
  return new AdbDeviceProvider(ports);
}
