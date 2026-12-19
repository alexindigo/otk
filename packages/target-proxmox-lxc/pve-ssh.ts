// SPDX-License-Identifier: LGPL-3.0-only
import { encodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import {
  TargetError,
  type TargetExecEvent,
  type TargetExecInput,
  type TargetPullEvent,
  type TargetPullInput,
  type TargetSnapshot,
  type TargetState,
  type TargetSyncInput,
  type TargetSyncResult,
} from "@otk/target-contract";
import {
  BoundedAsyncQueue,
  buildHardenedSshArgs,
  buildRemoteExecScript,
  buildRemoteSyncScript,
  buildSshEnv,
  createJobNonce,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_SYNC_MAX_BYTES,
  encodeRemotePosixScript,
  type KnownHostsLease,
  type KnownHostsStore,
  resolveGuestSubdir,
  sharedKnownHostsStore,
  shellQuote,
  SSH_MAX_COMMAND_BYTES,
  type SshProcess,
  type SshRunOptions,
  type SshSpawner,
  StderrTrailerFilter,
} from "@otk/target-ssh-core";
import {
  type ProxmoxSshManagementConfig,
  validateSnapshotName,
} from "./config.ts";
import {
  isProxmoxCtidCollisionError,
  isProxmoxNotFoundError,
  isProxmoxNotRunningError,
  isUsableGuestIpv4,
  mapProxmoxState,
  type ProxmoxCloneOutcome,
  type ProxmoxCloneRequest,
  type ProxmoxConfigResult,
  type ProxmoxConfigUpdate,
  type ProxmoxContainerConfig,
  type ProxmoxContainerSummary,
  type ProxmoxManager,
  type ProxmoxStatusResult,
} from "./manager.ts";

const STDERR_SNIPPET_MAX_BYTES = 2048;
const textEncoder = new TextEncoder();

export interface PctOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PctRunner = (
  args: readonly string[],
  options?: { readonly signal?: AbortSignal },
) => Promise<PctOutput>;

interface PctSshOptions extends SshRunOptions {
  readonly node: string;
  readonly stateDir?: string;
}

/** Build a sanitized `known_hosts` target key for a Proxmox management host,
 *  strictly isolated from any guest container `known_hosts` entry. */
export function managementKnownHostsKey(
  mgmt: ProxmoxSshManagementConfig,
): string {
  const safeHost = mgmt.managementHost.replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const portSuffix = mgmt.managementPort ? `-${mgmt.managementPort}` : "";
  return `pve-mgmt-${safeHost}${portSuffix}`.slice(0, 128);
}

async function resolveManagementLease(
  mgmt: ProxmoxSshManagementConfig,
  options?: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  },
): Promise<KnownHostsLease> {
  if (mgmt.managementKnownHosts) {
    return {
      knownHostsFile: mgmt.managementKnownHosts,
      hostKeyPolicy: "strict",
      tryCommitEarly: () => Promise.resolve(false),
      commit: () => Promise.resolve(),
      release() {},
    };
  }
  const store = options?.knownHostsStore ??
    (options?.stateDir ? sharedKnownHostsStore(options.stateDir) : undefined);
  if (store) {
    return await store.acquire(managementKnownHostsKey(mgmt));
  }
  return {
    knownHostsFile: undefined,
    hostKeyPolicy: "accept-new",
    tryCommitEarly: () => Promise.resolve(false),
    commit: () => Promise.resolve(),
    release() {},
  };
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function appendBoundedSnippet(
  current: Uint8Array,
  incoming: Uint8Array,
): Uint8Array {
  if (incoming.byteLength === 0) return current;
  if (incoming.byteLength >= STDERR_SNIPPET_MAX_BYTES) {
    return incoming.slice(incoming.byteLength - STDERR_SNIPPET_MAX_BYTES);
  }
  const total = current.byteLength + incoming.byteLength;
  if (total <= STDERR_SNIPPET_MAX_BYTES) {
    const out = new Uint8Array(total);
    out.set(current, 0);
    out.set(incoming, current.byteLength);
    return out;
  }
  const drop = total - STDERR_SNIPPET_MAX_BYTES;
  const out = new Uint8Array(STDERR_SNIPPET_MAX_BYTES);
  out.set(current.subarray(drop), 0);
  out.set(incoming, current.byteLength - drop);
  return out;
}

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Build the shell-quoted host command running `pct` (or `sudo -n pct`). */
export function buildPctHostInvocation(
  args: readonly string[],
  useSudo = false,
): string {
  const cmd = useSudo ? ["sudo", "-n", "pct", ...args] : ["pct", ...args];
  return cmd.map(shellQuote).join(" ");
}

function requireProxmoxNode(node: string): string {
  // pmxcfs publishes the local Proxmox node in this symlink. Check it on the
  // same SSH connection as pct, independently of the host alias or address.
  return [
    `if [ "$(readlink /etc/pve/local)" != ${
      shellQuote(`nodes/${node}`)
    } ]; then`,
    "  printf '%s\\n' 'Proxmox node does not match target configuration' >&2",
    "  exit 1",
    "fi",
  ].join("\n");
}

/**
 * Build a binary-safe non-interactive `pct exec <ctid> -- /bin/sh -c ...` command
 * wrapped in base64 for execution over hardened host SSH.
 */
export function buildPctExecRemoteCommand(
  ctid: number,
  guestScript: string,
  options: { readonly node: string; readonly useSudo?: boolean },
): string {
  const b64 = encodeBase64(textEncoder.encode(guestScript));
  const guestEval = `eval "$(printf %s ${b64} | base64 -d)"`;
  const hostInvocation = `exec ${
    buildPctHostInvocation(
      ["exec", String(ctid), "--", "/bin/sh", "-c", guestEval],
      options.useSudo === true,
    )
  }`;
  const wrapped = encodeRemotePosixScript(
    `${requireProxmoxNode(options.node)}\n${hostInvocation}`,
    "linux",
  );
  const size = textEncoder.encode(wrapped).byteLength;
  if (size >= SSH_MAX_COMMAND_BYTES) {
    throw new Error(
      `Encoded pct exec command size (${size} bytes) exceeds ${SSH_MAX_COMMAND_BYTES} byte limit`,
    );
  }
  return wrapped;
}

/** Create a `PctRunner` that executes strictly shell-quoted `pct` commands over hardened SSH. */
export function createSshPctRunner(
  ssh: SshSpawner,
  mgmt: ProxmoxSshManagementConfig,
  options: PctSshOptions,
): PctRunner {
  return async (
    args: readonly string[],
    callOptions?: { readonly signal?: AbortSignal },
  ): Promise<PctOutput> => {
    const signal = callOptions?.signal;
    if (signal?.aborted) {
      throw new DOMException("pct command aborted", "AbortError");
    }

    const nonce = createJobNonce();
    const quoted = buildPctHostInvocation(args, mgmt.pctUseSudo === true);
    const script = [
      "export LC_ALL=C",
      requireProxmoxNode(options.node),
      quoted,
      "otk_rc=$?",
      `printf '\\nOTK-EXIT:%s:%s:\\n' ${shellQuote(nonce)} "$otk_rc" >&2`,
      'exit "$otk_rc"',
    ].join("\n");
    const remoteCommand = encodeRemotePosixScript(script, "linux");
    const lease = await resolveManagementLease(mgmt, options);

    let proc: SshProcess | undefined;
    const onAbort = () => proc?.kill("SIGTERM");

    try {
      const sshArgs = buildHardenedSshArgs({
        host: mgmt.managementHost,
        sshUser: mgmt.managementSshUser,
        port: mgmt.managementPort,
        sshKeyPath: mgmt.managementSshKeyPath,
        knownHostsFile: lease.knownHostsFile,
        hostKeyPolicy: lease.hostKeyPolicy,
        remoteCommand,
      });
      const env = buildSshEnv({
        sshKeyPath: mgmt.managementSshKeyPath,
        baseEnv: options.baseEnv,
      });

      proc = ssh(sshArgs, { stdin: "null", env });
      if (signal?.aborted) {
        proc.kill("SIGTERM");
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }

      const [stdoutBytes, stderrBytes, status] = await Promise.all([
        readStreamBytes(proc.stdout),
        readStreamBytes(proc.stderr),
        proc.status,
      ]);
      await lease.commit();

      if (signal?.aborted) {
        throw new DOMException("pct command aborted", "AbortError");
      }

      const filter = new StderrTrailerFilter(nonce);
      const safeChunks: Uint8Array[] = [];
      const pushed = filter.push(stderrBytes);
      if (pushed && pushed.byteLength > 0) safeChunks.push(pushed);
      const flushed = filter.flush();
      if (flushed.remainder && flushed.remainder.byteLength > 0) {
        safeChunks.push(flushed.remainder);
      }

      let stderrLen = 0;
      for (const chunk of safeChunks) stderrLen += chunk.byteLength;
      const cleanStderr = new Uint8Array(stderrLen);
      let off = 0;
      for (const chunk of safeChunks) {
        cleanStderr.set(chunk, off);
        off += chunk.byteLength;
      }

      const dec = new TextDecoder();
      const stderrText = dec.decode(cleanStderr);
      if (!flushed.trailer.found) {
        throw new TargetError(
          "management_transport_failed",
          "Proxmox SSH management transport failed",
          {
            status: 502,
            cause: new Error(
              stderrText.trim() || `SSH exited with code ${status.code}`,
            ),
          },
        );
      }

      return {
        code: flushed.trailer.code,
        stdout: dec.decode(stdoutBytes),
        stderr: stderrText,
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await lease.commit().catch(() => {});
      lease.release();
    }
  };
}

/** Parse `pct list` output into container summaries. */
export function parsePctListOutput(stdout: string): ProxmoxContainerSummary[] {
  const results: ProxmoxContainerSummary[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^VMID\b/i.test(line)) continue;
    const match = /^(\d+)\s+(\S+)(?:\s+(\S.*))?$/.exec(line);
    if (!match) continue;
    const ctid = Number(match[1]);
    if (!Number.isInteger(ctid)) continue;
    const status = mapProxmoxState(match[2]);
    const rest = match[3]?.trim();
    // `pct list` columns: VMID Status Lock Name (Lock is often empty).
    let name: string | undefined;
    if (rest) {
      const parts = rest.split(/\s+/);
      name = parts.length >= 2 ? parts.slice(1).join(" ") : parts[0];
    }
    results.push({ ctid, status, ...(name ? { name } : {}) });
  }
  return results;
}

/** Parse `pct status <ctid>` output (e.g. `status: running`). */
export function parsePctStatusOutput(stdout: string): TargetState {
  const match = /\bstatus:\s*(\S+)/i.exec(stdout);
  return match ? mapProxmoxState(match[1]) : "unknown";
}

function decodePctCommentLine(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Parse `pct config <ctid>` key/value and `#` comment description lines. */
export function parsePctConfigOutput(
  ctid: number,
  stdout: string,
): ProxmoxContainerConfig {
  const raw: Record<string, string> = {};
  const commentLines: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      commentLines.push(decodePctCommentLine(trimmed.slice(1)).trim());
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key) raw[key] = value;
  }

  const description = raw.description !== undefined
    ? raw.description
    : commentLines.length > 0
    ? commentLines.join("\n")
    : undefined;

  return {
    ctid,
    unprivileged: raw.unprivileged === "1",
    ...(raw.features !== undefined ? { features: raw.features } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(raw.tags !== undefined ? { tags: raw.tags } : {}),
    ...(raw.net0 !== undefined ? { net0: raw.net0 } : {}),
    raw,
  };
}

/** Parse `pct listsnapshot <ctid>` tree output, excluding Proxmox's `current` pseudo-entry. */
export function parsePctListSnapshotOutput(stdout: string): TargetSnapshot[] {
  const snapshots: TargetSnapshot[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Proxmox prints lines like: `` `-> snap-name   2026-12-16 10:00:00   desc ``
    const match = /`->\s+(\S+)(?:\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}))?/
      .exec(line);
    if (!match) continue;
    const name = match[1];
    if (!name || name === "current") continue;
    let createdAt: number | undefined;
    if (match[2]) {
      const parsed = Date.parse(match[2].replace(" ", "T") + "Z");
      if (Number.isFinite(parsed)) createdAt = Math.floor(parsed / 1000);
    }
    snapshots.push({
      name,
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
  }
  return snapshots;
}

/** Parse `ip -4 -o addr show scope global` output for a usable container IPv4 address. */
export function parseGuestIpv4Output(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /\binet\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?\b/.exec(line);
    if (match && isUsableGuestIpv4(match[1])) {
      return match[1];
    }
  }
  return undefined;
}

/** Create a `ProxmoxManager` backed by `pct` commands (via hardened SSH or injected fake `PctRunner`). */
export function createPctProxmoxManager(pct: PctRunner): ProxmoxManager {
  return {
    async listContainers(
      signal?: AbortSignal,
    ): Promise<readonly ProxmoxContainerSummary[]> {
      const res = await pct(["list"], { signal });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_list_failed",
          "Failed to list Proxmox LXC containers",
          {
            status: 502,
            cause: new Error(
              res.stderr.trim() || `pct list exited ${res.code}`,
            ),
          },
        );
      }
      return parsePctListOutput(res.stdout);
    },

    async getStatus(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<ProxmoxStatusResult> {
      const res = await pct(["status", String(ctid)], { signal });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (isProxmoxNotFoundError(msg, ctid)) {
          return {
            state: "unknown",
            notFound: true,
            detail: `CT ${ctid} does not exist`,
          };
        }
        return {
          state: "error",
          detail: msg || `pct status failed (${res.code})`,
        };
      }
      return { state: parsePctStatusOutput(res.stdout) };
    },

    async getConfig(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<ProxmoxConfigResult> {
      const res = await pct(["config", String(ctid)], { signal });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (isProxmoxNotFoundError(msg, ctid)) {
          return { notFound: true };
        }
        throw new TargetError(
          "proxmox_config_failed",
          `Failed to inspect Proxmox LXC ${ctid} configuration`,
          {
            status: 502,
            cause: new Error(msg || `pct config exited ${res.code}`),
          },
        );
      }
      return { config: parsePctConfigOutput(ctid, res.stdout) };
    },

    async updateConfig(
      ctid: number,
      update: ProxmoxConfigUpdate,
      signal?: AbortSignal,
    ): Promise<void> {
      const args = ["set", String(ctid)];
      if (update.features !== undefined) {
        args.push("--features", update.features);
      }
      if (update.description !== undefined) {
        args.push("--description", update.description);
      }
      if (update.tags !== undefined) {
        args.push("--tags", update.tags);
      }
      if (update.net0 !== undefined) {
        args.push("--net0", update.net0);
      }
      if (args.length === 2) return;
      const res = await pct(args, { signal });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_set_failed",
          `Failed to update Proxmox LXC ${ctid} configuration`,
          {
            status: 502,
            cause: new Error(res.stderr.trim() || `pct set exited ${res.code}`),
          },
        );
      }
    },

    async cloneContainer(
      req: ProxmoxCloneRequest,
      signal?: AbortSignal,
    ): Promise<ProxmoxCloneOutcome> {
      const args = [
        "clone",
        String(req.templateCtid),
        String(req.newCtid),
        "--hostname",
        req.hostname,
        "--full",
        req.cloneMode === "full" ? "1" : "0",
      ];
      if (req.description) {
        args.push("--description", req.description);
      }
      if (req.storage && req.cloneMode === "full") {
        args.push("--storage", req.storage);
      }
      const res = await pct(args, { signal });
      if (res.code === 0) return { ok: true };
      const msg = res.stderr.trim() || res.stdout.trim() ||
        `pct clone exited ${res.code}`;
      return {
        ok: false,
        collision: isProxmoxCtidCollisionError(msg),
        message: msg,
      };
    },

    async startContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await pct(["start", String(ctid)], { signal });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (/already running/i.test(msg)) return;
        throw new TargetError(
          "proxmox_start_failed",
          `Failed to start Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(msg || `pct start exited ${res.code}`),
          },
        );
      }
    },

    async shutdownContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await pct(["shutdown", String(ctid)], { signal });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (isProxmoxNotRunningError(msg, ctid)) return;
        throw new TargetError(
          "proxmox_stop_failed",
          `Failed to shut down Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(msg || `pct shutdown exited ${res.code}`),
          },
        );
      }
    },

    async stopContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await pct(["stop", String(ctid)], { signal });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (
          isProxmoxNotRunningError(msg, ctid) ||
          isProxmoxNotFoundError(msg, ctid)
        ) {
          return;
        }
        throw new TargetError(
          "proxmox_stop_failed",
          `Failed to stop Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(msg || `pct stop exited ${res.code}`),
          },
        );
      }
    },

    async destroyContainer(ctid: number, signal?: AbortSignal): Promise<void> {
      const res = await pct(["destroy", String(ctid), "--purge", "1"], {
        signal,
      });
      if (res.code !== 0) {
        const msg = res.stderr.trim() || res.stdout.trim();
        if (isProxmoxNotFoundError(msg, ctid)) return;
        throw new TargetError(
          "proxmox_destroy_failed",
          `Failed to destroy Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(msg || `pct destroy exited ${res.code}`),
          },
        );
      }
    },

    async discoverGuestIp(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<string | undefined> {
      const res = await pct(
        [
          "exec",
          String(ctid),
          "--",
          "ip",
          "-4",
          "-o",
          "addr",
          "show",
          "scope",
          "global",
        ],
        { signal },
      );
      if (res.code !== 0) return undefined;
      return parseGuestIpv4Output(res.stdout);
    },

    async listSnapshots(
      ctid: number,
      signal?: AbortSignal,
    ): Promise<readonly TargetSnapshot[]> {
      const res = await pct(["listsnapshot", String(ctid)], { signal });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_snapshot_list_failed",
          `Failed to list snapshots for Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(
              res.stderr.trim() || `pct listsnapshot exited ${res.code}`,
            ),
          },
        );
      }
      return parsePctListSnapshotOutput(res.stdout);
    },

    async createSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<TargetSnapshot> {
      const safeName = validateSnapshotName(name);
      const res = await pct(["snapshot", String(ctid), safeName], { signal });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_snapshot_create_failed",
          `Failed to create snapshot "${safeName}" on Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(
              res.stderr.trim() || `pct snapshot exited ${res.code}`,
            ),
          },
        );
      }
      return { name: safeName, createdAt: Math.floor(Date.now() / 1000) };
    },

    async revertSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<void> {
      const safeName = validateSnapshotName(name);
      const res = await pct(["rollback", String(ctid), safeName], { signal });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_snapshot_revert_failed",
          `Failed to roll back snapshot "${safeName}" on Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(
              res.stderr.trim() || `pct rollback exited ${res.code}`,
            ),
          },
        );
      }
    },

    async deleteSnapshot(
      ctid: number,
      name: string,
      signal?: AbortSignal,
    ): Promise<void> {
      const safeName = validateSnapshotName(name);
      const res = await pct(["delsnapshot", String(ctid), safeName], {
        signal,
      });
      if (res.code !== 0) {
        throw new TargetError(
          "proxmox_snapshot_delete_failed",
          `Failed to delete snapshot "${safeName}" on Proxmox LXC ${ctid}`,
          {
            status: 502,
            cause: new Error(
              res.stderr.trim() || `pct delsnapshot exited ${res.code}`,
            ),
          },
        );
      }
    },
  };
}

/**
 * Execute a command inside a Proxmox LXC container via binary-safe non-interactive
 * `pct exec <ctid> -- /bin/sh -c ...` over hardened host SSH.
 * Uses POSIX `set -m` process-group cancellation, disk-backed `TMPDIR=<workspace>/tmp`,
 * bounded backpressure, and `OTK-EXIT:<nonce>` trailer parsing so real exit 255 is
 * strictly distinguished from SSH/pct transport errors.
 */
export async function* pctExecOverSsh(
  ssh: SshSpawner,
  mgmt: ProxmoxSshManagementConfig,
  ctid: number,
  workspace: string,
  input: TargetExecInput,
  options: PctSshOptions,
): AsyncIterable<TargetExecEvent> {
  if (input.signal?.aborted) {
    yield { t: "error", message: "Command aborted" };
    return;
  }

  const nonce = createJobNonce();
  const guestScript = buildRemoteExecScript(workspace, input, nonce);
  const remoteCommand = buildPctExecRemoteCommand(ctid, guestScript, {
    node: options.node,
    useSudo: mgmt.pctUseSudo,
  });
  const lease = await resolveManagementLease(mgmt, options);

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
    if (!proc.stdin) {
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

  try {
    const args = buildHardenedSshArgs({
      host: mgmt.managementHost,
      sshUser: mgmt.managementSshUser,
      port: mgmt.managementPort,
      sshKeyPath: mgmt.managementSshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: mgmt.managementSshKeyPath,
      baseEnv: options.baseEnv,
    });

    proc = ssh(args, { stdin: "piped", env });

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

    const pumpStderr = async () => {
      const reader = proc!.stderr.getReader();
      stderrReader = reader;
      let trailerResult: ReturnType<StderrTrailerFilter["flush"]>["trailer"] = {
        found: false,
      };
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
        trailerResult = flushed.trailer;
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
      return trailerResult;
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
          ? `pct exec transport failed (${suffix}): ${detail}`
          : `pct exec transport failed (${suffix})`,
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
        proc.status,
      ]);
    }
    await lease.commit().catch(() => {});
    lease.release();
  }
}

/** Stream a tar archive into a Proxmox LXC container via binary-safe `pct exec`. */
export async function pctSyncOverSsh(
  ssh: SshSpawner,
  mgmt: ProxmoxSshManagementConfig,
  ctid: number,
  workspace: string,
  input: TargetSyncInput,
  options: PctSshOptions,
): Promise<TargetSyncResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_SYNC_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("sync maxBytes must be a positive integer");
  }
  const destination = resolveGuestSubdir(workspace, input.subdir);
  if (input.signal?.aborted) {
    void input.stream.cancel().catch(() => {});
    throw new Error("Sync aborted");
  }

  const jobID = randomHex(8);
  const guestScript = buildRemoteSyncScript(workspace, destination, jobID);
  const remoteCommand = buildPctExecRemoteCommand(ctid, guestScript, {
    node: options.node,
    useSudo: mgmt.pctUseSudo,
  });
  const lease = await resolveManagementLease(mgmt, options);

  let proc: SshProcess | undefined;
  let archiveReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abortError = new DOMException("Sync aborted", "AbortError");
  const onAbort = () => {
    void archiveReader?.cancel(abortError).catch(() => {});
    proc?.kill("SIGTERM");
  };

  try {
    const args = buildHardenedSshArgs({
      host: mgmt.managementHost,
      sshUser: mgmt.managementSshUser,
      port: mgmt.managementPort,
      sshKeyPath: mgmt.managementSshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: mgmt.managementSshKeyPath,
      baseEnv: options.baseEnv,
    });

    proc = ssh(args, { stdin: "piped", env });
    const stderrPromise = new Response(proc.stderr).text().catch(() => "");
    const stdoutPromise = proc.stdout.cancel().catch(() => {});

    let bytes = 0;
    const writer = proc.stdin!.getWriter();
    const reader = input.stream.getReader();
    archiveReader = reader;
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (input.signal?.aborted) throw abortError;
        if (done) break;
        if (bytes + value.byteLength > maxBytes) {
          throw new Error(`sync stream exceeded ${maxBytes} bytes`);
        }
        bytes += value.byteLength;
        await writer.write(value);
      }
      await writer.close();
    } catch (error) {
      void reader.cancel(error).catch(() => {});
      await writer.abort(error).catch(() => {});
      proc.kill("SIGTERM");
      await Promise.allSettled([proc.status, stderrPromise, stdoutPromise]);
      throw input.signal?.aborted ? abortError : error;
    } finally {
      archiveReader = undefined;
      reader.releaseLock();
      writer.releaseLock();
    }

    const [status, stderr] = await Promise.all([
      proc.status,
      stderrPromise,
      stdoutPromise,
    ]);
    await lease.commit();

    if (input.signal?.aborted) throw abortError;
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Stream a file out of a Proxmox LXC container via binary-safe `pct exec` with verified SHA-256. */
export async function* pctPullOverSsh(
  ssh: SshSpawner,
  mgmt: ProxmoxSshManagementConfig,
  ctid: number,
  input: TargetPullInput,
  options: PctSshOptions,
): AsyncIterable<TargetPullEvent> {
  if (input.signal?.aborted) {
    yield { t: "error", message: "Pull aborted" };
    return;
  }
  if (!input.path || hasControlChars(input.path)) {
    throw new Error(
      "pull path must be a non-empty path without control characters",
    );
  }

  const remoteCommand = buildPctExecRemoteCommand(
    ctid,
    `exec cat -- ${shellQuote(input.path)}`,
    { node: options.node, useSudo: mgmt.pctUseSudo },
  );
  const lease = await resolveManagementLease(mgmt, options);

  let proc: SshProcess | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stderrPromise: Promise<string> | undefined;
  let finishedNaturally = false;
  const onAbort = () => proc?.kill("SIGTERM");

  try {
    const args = buildHardenedSshArgs({
      host: mgmt.managementHost,
      sshUser: mgmt.managementSshUser,
      port: mgmt.managementPort,
      sshKeyPath: mgmt.managementSshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({
      sshKeyPath: mgmt.managementSshKeyPath,
      baseEnv: options.baseEnv,
    });

    proc = ssh(args, { stdin: "null", env });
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
