// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { isAbsolute } from "@std/path";
import type {
  TargetDiscoverOptions,
  TargetPreset,
  TargetRecord,
} from "@otk/target-contract";
import {
  buildHardenedSshArgs,
  buildSshEnv,
  createJobNonce,
  encodeRemotePosixScript,
  type KnownHostsLease,
  type KnownHostsStore,
  sharedKnownHostsStore,
  shellQuote,
  type SshProcess,
  type SshSpawner,
  StderrTrailerFilter,
  validateSshHost,
  validateSshUser,
} from "@otk/target-ssh-core";
import { validateSshTargetConfig } from "./config.ts";

const DISCOVERY_CONCURRENCY = 4;
const DISCOVERY_ENDPOINT_TIMEOUT_MS = 15_000;
const DISCOVERY_QGA_TIMEOUT_MS = 5_000;

export interface ProxmoxSshEndpoint {
  readonly key: string;
  readonly node: string;
  readonly managementHost: string;
  readonly managementPort?: number;
  readonly managementSshUser: string;
  readonly managementSshKeyPath: string;
  readonly managementKnownHosts?: string;
  readonly useSudo?: boolean;
}

export interface ProxmoxQemuSummary {
  readonly vmid: number;
  readonly name: string;
  readonly status: string;
}

export interface ProxmoxQemuConfig {
  readonly template: boolean;
  readonly ostype?: string;
  readonly agentEnabled: boolean;
  readonly macAddress?: string;
  readonly description?: string;
  readonly raw: Readonly<Record<string, string>>;
}

export interface QmOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type QmRunner = (
  endpoint: ProxmoxSshEndpoint,
  args: readonly string[],
  options?: { readonly signal?: AbortSignal },
) => Promise<QmOutput>;

export interface GuestSshCredentials {
  readonly sshKeyPath?: string;
  readonly knownHosts?: string;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function optionalNonEmptyString(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = raw[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalAbsolutePath(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = optionalNonEmptyString(raw, key);
  if (!value || !isAbsolute(value) || hasControlChars(value)) return undefined;
  return value;
}

function optionalPort(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = raw[key];
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return undefined;
  return num !== 22 ? num : undefined;
}

/** Extract deduplicated Proxmox VE SSH management endpoints from existing targets. */
export function extractProxmoxSshEndpoints(
  existingTargets?: readonly TargetRecord[],
): ProxmoxSshEndpoint[] {
  if (!existingTargets || existingTargets.length === 0) return [];
  const byKey = new Map<string, ProxmoxSshEndpoint>();

  for (const target of existingTargets) {
    if (target.provider !== "proxmox-lxc") continue;
    const transport = optionalNonEmptyString(
      target.config,
      "managementTransport",
    ) ?? "ssh";
    if (transport !== "ssh") continue;

    const node = optionalNonEmptyString(target.config, "node");
    const hostRaw = optionalNonEmptyString(target.config, "managementHost");
    const userRaw = optionalNonEmptyString(target.config, "managementSshUser");
    const keyPath = optionalAbsolutePath(target.config, "managementSshKeyPath");
    if (!node || !hostRaw || !userRaw || !keyPath) continue;

    let managementHost: string;
    let managementSshUser: string;
    try {
      managementHost = validateSshHost(hostRaw);
      managementSshUser = validateSshUser(userRaw);
    } catch {
      continue;
    }

    const managementPort = optionalPort(target.config, "managementPort");
    const managementKnownHosts = optionalAbsolutePath(
      target.config,
      "managementKnownHosts",
    );
    const useSudo = target.config.pctUseSudo === true;
    const key = `${managementHost.toLowerCase()}:${
      managementPort ?? 22
    }:${managementSshUser}:${node.toLowerCase()}`;
    if (byKey.has(key)) continue;

    byKey.set(key, {
      key,
      node,
      managementHost,
      ...(managementPort !== undefined ? { managementPort } : {}),
      managementSshUser,
      managementSshKeyPath: keyPath,
      ...(managementKnownHosts ? { managementKnownHosts } : {}),
      ...(useSudo ? { useSudo } : {}),
    });
  }

  return [...byKey.values()];
}

/** Infer default guest `sshKeyPath` and `knownHosts` from existing targets. */
export function inferDefaultGuestSshCredentials(
  existingTargets?: readonly TargetRecord[],
): GuestSshCredentials {
  if (!existingTargets || existingTargets.length === 0) return {};
  let sshKeyPath: string | undefined;
  let knownHosts: string | undefined;

  for (const target of existingTargets) {
    if (
      target.provider !== "ssh-target" && target.provider !== "libvirt-local"
    ) {
      continue;
    }
    sshKeyPath ??= optionalAbsolutePath(target.config, "sshKeyPath");
    knownHosts ??= optionalAbsolutePath(target.config, "knownHosts");
    if (sshKeyPath && knownHosts) return { sshKeyPath, knownHosts };
  }

  for (const target of existingTargets) {
    if (target.provider !== "proxmox-lxc") continue;
    sshKeyPath ??= optionalAbsolutePath(target.config, "guestSshKeyPath");
    knownHosts ??= optionalAbsolutePath(target.config, "guestKnownHosts");
    if (sshKeyPath && knownHosts) break;
  }

  return {
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
  };
}

/** Parse `qm list` output into QEMU VM summaries. */
export function parseQmListOutput(stdout: string): ProxmoxQemuSummary[] {
  const results: ProxmoxQemuSummary[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^VMID\b/i.test(line)) continue;
    const match = /^(\d+)\s+(\S+)\s+(\S+)\b/.exec(line);
    if (!match) continue;
    const vmid = Number(match[1]);
    if (!Number.isInteger(vmid)) continue;
    results.push({
      vmid,
      name: match[2],
      status: match[3].toLowerCase(),
    });
  }
  return results;
}

function decodeProxmoxComment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractMacFromNetConfig(value?: string): string | undefined {
  if (!value) return undefined;
  const match = /\b([0-9a-f]{2}(?::[0-9a-f]{2}){5})\b/i.exec(value);
  return match ? match[1].toLowerCase() : undefined;
}

function parseQemuAgentEnabled(value?: string): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "1" || trimmed.startsWith("1,")) return true;
  if (/\benabled=1\b/.test(trimmed)) return true;
  return false;
}

/** Parse `qm config <vmid>` output (stopping before any `[snapshot]` section). */
export function parseQmConfigOutput(stdout: string): ProxmoxQemuConfig {
  const raw: Record<string, string> = {};
  const commentLines: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[")) break;
    if (trimmed.startsWith("#")) {
      commentLines.push(decodeProxmoxComment(trimmed.slice(1)).trim());
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key) raw[key] = value;
  }

  const description = raw.description !== undefined
    ? decodeProxmoxComment(raw.description)
    : commentLines.length > 0
    ? commentLines.join("\n")
    : undefined;

  let macAddress = extractMacFromNetConfig(raw.net0);
  if (!macAddress) {
    for (const [key, value] of Object.entries(raw)) {
      if (/^net\d+$/.test(key)) {
        macAddress = extractMacFromNetConfig(value);
        if (macAddress) break;
      }
    }
  }

  return {
    template: raw.template === "1",
    ...(raw.ostype ? { ostype: raw.ostype } : {}),
    agentEnabled: parseQemuAgentEnabled(raw.agent),
    ...(macAddress ? { macAddress } : {}),
    ...(description !== undefined ? { description } : {}),
    raw,
  };
}

function isUsableGuestIpv4(ip: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return false;
  if (ip.startsWith("127.") || ip.startsWith("169.254.") || ip === "0.0.0.0") {
    return false;
  }
  return ip.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function normalizeMac(mac: string): string {
  return mac.trim().toLowerCase().replaceAll("-", ":");
}

function firstIpv4FromInterface(
  iface: Record<string, unknown>,
): string | undefined {
  const addresses = iface["ip-addresses"];
  if (!Array.isArray(addresses)) return undefined;
  for (const entry of addresses) {
    if (!entry || typeof entry !== "object") continue;
    const addr = entry as Record<string, unknown>;
    if (
      addr["ip-address-type"] === "ipv4" &&
      typeof addr["ip-address"] === "string" &&
      isUsableGuestIpv4(addr["ip-address"])
    ) {
      return addr["ip-address"];
    }
  }
  return undefined;
}

/** Extract a usable guest IPv4 from `qm guest cmd <vmid> network-get-interfaces` JSON,
 *  preferring the interface whose MAC matches `expectedMac`. */
export function parseQgaNetworkInterfacesIpv4(
  stdout: string,
  expectedMac?: string,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseJson(stdout);
  } catch {
    return undefined;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" &&
        Array.isArray((parsed as Record<string, unknown>).result)
    ? (parsed as Record<string, unknown>).result as unknown[]
    : undefined;
  if (!list) return undefined;

  const targetMac = expectedMac ? normalizeMac(expectedMac) : undefined;
  let fallbackIp: string | undefined;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    if (name === "lo" || /loopback/i.test(name)) continue;

    const ip = firstIpv4FromInterface(rec);
    if (!ip) continue;

    if (targetMac && typeof rec["hardware-address"] === "string") {
      if (normalizeMac(rec["hardware-address"]) === targetMac) {
        return ip;
      }
    }
    fallbackIp ??= ip;
  }

  return fallbackIp;
}

/** Return true iff a Proxmox QEMU `ostype` denotes a Windows guest. */
export function isWindowsOsType(ostype?: string): boolean {
  return /^(?:win|w2k|wvista|wxp)/i.test(ostype?.trim() ?? "");
}

function managementKnownHostsKey(endpoint: ProxmoxSshEndpoint): string {
  const safeHost = endpoint.managementHost.replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const portSuffix = endpoint.managementPort
    ? `-${endpoint.managementPort}`
    : "";
  return `pve-mgmt-${safeHost}${portSuffix}`.slice(0, 128);
}

async function resolveManagementLease(
  endpoint: ProxmoxSshEndpoint,
  options: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  },
): Promise<KnownHostsLease> {
  if (endpoint.managementKnownHosts) {
    return {
      knownHostsFile: endpoint.managementKnownHosts,
      hostKeyPolicy: "strict",
      tryCommitEarly: () => Promise.resolve(false),
      commit: () => Promise.resolve(),
      release() {},
    };
  }
  const store = options.knownHostsStore ??
    (options.stateDir ? sharedKnownHostsStore(options.stateDir) : undefined);
  if (store) {
    return await store.acquire(managementKnownHostsKey(endpoint));
  }
  return {
    knownHostsFile: undefined,
    hostKeyPolicy: "accept-new",
    tryCommitEarly: () => Promise.resolve(false),
    commit: () => Promise.resolve(),
    release() {},
  };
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

/** Build a `QmRunner` executing shell-quoted `qm` commands over hardened OpenSSH. */
export function createSshQmRunner(
  ssh: SshSpawner,
  options: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
    readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): QmRunner {
  return async (
    endpoint: ProxmoxSshEndpoint,
    args: readonly string[],
    callOptions?: { readonly signal?: AbortSignal },
  ): Promise<QmOutput> => {
    const signal = callOptions?.signal;
    if (signal?.aborted) {
      throw new DOMException("qm command aborted", "AbortError");
    }

    const nonce = createJobNonce();
    const cmd = endpoint.useSudo
      ? ["sudo", "-n", "qm", ...args]
      : ["qm", ...args];
    const quoted = cmd.map(shellQuote).join(" ");
    const script = [
      "export LC_ALL=C",
      quoted,
      "otk_rc=$?",
      `printf '\\nOTK-EXIT:%s:%s:\\n' ${shellQuote(nonce)} "$otk_rc" >&2`,
      'exit "$otk_rc"',
    ].join("\n");
    const remoteCommand = encodeRemotePosixScript(script, "linux");
    const lease = await resolveManagementLease(endpoint, options);

    let proc: SshProcess | undefined;
    const onAbort = () => proc?.kill("SIGTERM");

    try {
      const sshArgs = buildHardenedSshArgs({
        host: endpoint.managementHost,
        sshUser: endpoint.managementSshUser,
        port: endpoint.managementPort,
        sshKeyPath: endpoint.managementSshKeyPath,
        knownHostsFile: lease.knownHostsFile,
        hostKeyPolicy: lease.hostKeyPolicy,
        remoteCommand,
      });
      const env = buildSshEnv({
        sshKeyPath: endpoint.managementSshKeyPath,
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
        throw new DOMException("qm command aborted", "AbortError");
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
        throw new Error(
          stderrText.trim() || `SSH exited with code ${status.code}`,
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

function sanitizePresetId(raw: string, fallback: string): string {
  let slug = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (!slug || slug.startsWith("f-")) {
    slug = slug ? `${fallback}-${slug}` : fallback;
  }
  return slug.slice(0, 64);
}

function uniquePresetIDs(presets: readonly TargetPreset[]): TargetPreset[] {
  const ids = new Set<string>();
  return presets.map((preset) => {
    let id = preset.id.slice(0, 64);
    for (let count = 2; ids.has(id); count++) {
      const suffix = `-${count}`;
      id = `${preset.id.slice(0, 64 - suffix.length)}${suffix}`;
    }
    ids.add(id);
    return { ...preset, id };
  });
}

async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Discover running Proxmox QEMU VMs (Windows and Linux) via `qm list`, `qm config`,
 *  and QEMU Guest Agent `network-get-interfaces` across configured Proxmox SSH hosts. */
export async function discoverProxmoxQemuVms(
  qm: QmRunner,
  options?: TargetDiscoverOptions,
): Promise<readonly TargetPreset[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const endpoints = extractProxmoxSshEndpoints(options?.existingTargets);
  if (endpoints.length === 0) return [];

  const guestCreds = inferDefaultGuestSshCredentials(options?.existingTargets);
  const presets: TargetPreset[] = [];

  await Promise.all(
    endpoints.map(async (endpoint) => {
      const deadline = AbortSignal.timeout(DISCOVERY_ENDPOINT_TIMEOUT_MS);
      const activeSignal = signal
        ? AbortSignal.any([signal, deadline])
        : deadline;

      let vms: ProxmoxQemuSummary[];
      try {
        const listRes = await qm(endpoint, ["list"], { signal: activeSignal });
        if (listRes.code !== 0) return;
        vms = parseQmListOutput(listRes.stdout);
      } catch {
        signal?.throwIfAborted();
        return;
      }

      const discovered = await runBounded(
        vms,
        DISCOVERY_CONCURRENCY,
        async (vm) => {
          signal?.throwIfAborted();
          if (/^otk-f-/i.test(vm.name)) return undefined;
          if (vm.status !== "running") return undefined;

          let config: ProxmoxQemuConfig;
          try {
            const cfgRes = await qm(endpoint, ["config", String(vm.vmid)], {
              signal: activeSignal,
            });
            if (cfgRes.code !== 0) return undefined;
            config = parseQmConfigOutput(cfgRes.stdout);
          } catch {
            signal?.throwIfAborted();
            return undefined;
          }

          if (config.template) return undefined;
          if (
            config.description && /\botk-managed\s*=/i.test(config.description)
          ) {
            return undefined;
          }
          if (!config.agentEnabled) return undefined;

          let ip: string | undefined;
          try {
            const qgaDeadline = AbortSignal.timeout(DISCOVERY_QGA_TIMEOUT_MS);
            const qgaSignal = AbortSignal.any([activeSignal, qgaDeadline]);
            const qgaRes = await qm(
              endpoint,
              ["guest", "cmd", String(vm.vmid), "network-get-interfaces"],
              { signal: qgaSignal },
            );
            if (qgaRes.code === 0) {
              ip = parseQgaNetworkInterfacesIpv4(
                qgaRes.stdout,
                config.macAddress,
              );
            }
          } catch {
            signal?.throwIfAborted();
            return undefined;
          }
          if (!ip) return undefined;

          const isWindows = isWindowsOsType(config.ostype);
          const platform = isWindows ? "windows" : "linux";
          const workspace = isWindows
            ? "C:/Users/tester/work"
            : "/home/tester/work";
          try {
            const validated = validateSshTargetConfig({
              host: ip,
              sshUser: "tester",
              workspace,
              platform,
              ...(guestCreds.sshKeyPath
                ? { sshKeyPath: guestCreds.sshKeyPath }
                : {}),
              ...(guestCreds.knownHosts
                ? { knownHosts: guestCreds.knownHosts }
                : {}),
            });
            return {
              id: sanitizePresetId(`${vm.name}-${vm.vmid}`, `vm-${vm.vmid}`),
              label: `${vm.name} (VM ${vm.vmid})`,
              detail: `${vm.status} - ${
                config.ostype || platform
              } - ${ip} - ${endpoint.node}`,
              mode: "static",
              config: validated,
              capabilities: {},
            } satisfies TargetPreset;
          } catch {
            return undefined;
          }
        },
      );

      for (const preset of discovered) {
        if (preset) presets.push(preset);
      }
    }),
  );

  signal?.throwIfAborted();
  return uniquePresetIDs(
    presets.sort((left, right) => left.label.localeCompare(right.label)),
  );
}
