// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, normalize } from "@std/path";
import type { TargetSnapshot, TargetState } from "@otk/target-contract";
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
} from "@otk/target-ssh-core";
import {
  assertPathStrictlyInsideDir,
  type LibvirtHypervisorConfig,
  type LibvirtUri,
  normalizeLibvirtUuid,
} from "./config.ts";

export const OTK_METADATA_URI = "https://otk.local/ns/compute-target/1";
export const OTK_METADATA_KEY = "otk";

const SAFE_META_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export interface VirshOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type VirshRunner = (
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<VirshOutput>;

export type HypervisorCommandRunner = (
  program: string,
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<VirshOutput>;

export interface OtkManagedMetadata {
  readonly instance: string;
  readonly install: string;
}

export interface DomainBlockDevice {
  readonly type: string;
  readonly device: string;
  readonly target: string;
  readonly source: string;
}

export function virshEnv(uri: LibvirtUri): Record<string, string> {
  const basePath = Deno.env.get("PATH") ?? "/usr/bin:/bin";
  const env: Record<string, string> = {
    PATH: basePath,
    LC_ALL: "C",
  };
  if (uri === "qemu:///session") {
    const runtime = Deno.env.get("XDG_RUNTIME_DIR");
    if (runtime) env.XDG_RUNTIME_DIR = runtime;
    const home = Deno.env.get("HOME");
    if (home) {
      env.HOME = home;
      const userBin = `${home.replace(/\/+$/, "")}/bin`;
      const parts = basePath.split(":").filter(Boolean);
      if (!parts.includes(userBin)) {
        env.PATH = [...parts, userBin].join(":");
      }
    }
  }
  return env;
}

export async function defaultLocalCommandRunner(
  program: string,
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
): Promise<VirshOutput> {
  const output = await new Deno.Command(program, {
    args: [...args],
    clearEnv: true,
    env: options?.env ? { ...options.env } : {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      LC_ALL: "C",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: options?.signal,
  }).output();
  const dec = new TextDecoder();
  return {
    code: output.code,
    stdout: dec.decode(output.stdout),
    stderr: dec.decode(output.stderr),
  };
}

export function defaultVirshRunner(
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
): Promise<VirshOutput> {
  return defaultLocalCommandRunner("virsh", args, options);
}

/** Build a sanitized `known_hosts` target key for a LAN libvirt hypervisor,
 *  completely separate from any guest VM `known_hosts` key. */
export function hypervisorKnownHostsKey(hv: LibvirtHypervisorConfig): string {
  const safeHost = hv.hypervisorHost.replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const portSuffix = hv.hypervisorPort ? `-${hv.hypervisorPort}` : "";
  return `libvirt-hv-${safeHost}${portSuffix}`.slice(0, 128);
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

async function resolveHypervisorLease(
  hv: LibvirtHypervisorConfig,
  options?: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  },
): Promise<KnownHostsLease> {
  if (hv.hypervisorKnownHosts) {
    return {
      knownHostsFile: hv.hypervisorKnownHosts,
      hostKeyPolicy: "strict",
      tryCommitEarly: () => Promise.resolve(false),
      commit: () => Promise.resolve(),
      release() {},
    };
  }
  const store = options?.knownHostsStore ??
    (options?.stateDir ? sharedKnownHostsStore(options.stateDir) : undefined);
  if (store) {
    return await store.acquire(hypervisorKnownHostsKey(hv));
  }
  return {
    knownHostsFile: undefined,
    hostKeyPolicy: "accept-new",
    tryCommitEarly: () => Promise.resolve(false),
    commit: () => Promise.resolve(),
    release() {},
  };
}

/** Run a single command on a LAN libvirt hypervisor over hardened `@otk/target-ssh-core`.
 *  Uses the hypervisor's own SSH identity (`hypervisorSshUser`, `hypervisorSshKeyPath`,
 *  `hypervisorKnownHosts`) completely isolated from guest SSH credentials. */
export async function runHypervisorCommandOverSsh(
  ssh: SshSpawner,
  hv: LibvirtHypervisorConfig,
  program: string,
  args: readonly string[],
  options: {
    readonly signal?: AbortSignal;
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  } = {},
): Promise<VirshOutput> {
  if (options.signal?.aborted) {
    throw new DOMException("Hypervisor command aborted", "AbortError");
  }
  const nonce = createJobNonce();
  const quoted = [program, ...args].map(shellQuote).join(" ");
  const script = [
    "export LC_ALL=C",
    `${quoted}`,
    "otk_rc=$?",
    `printf '\\nOTK-EXIT:%s:%s:\\n' ${shellQuote(nonce)} "$otk_rc" >&2`,
    'exit "$otk_rc"',
  ].join("\n");
  const remoteCommand = encodeRemotePosixScript(script, "linux");
  let proc: SshProcess | undefined;
  const onAbort = () => proc?.kill("SIGTERM");
  const lease = await resolveHypervisorLease(hv, options);
  try {
    const sshArgs = buildHardenedSshArgs({
      host: hv.hypervisorHost,
      sshUser: hv.hypervisorSshUser,
      port: hv.hypervisorPort,
      sshKeyPath: hv.hypervisorSshKeyPath,
      knownHostsFile: lease.knownHostsFile,
      hostKeyPolicy: lease.hostKeyPolicy,
      remoteCommand,
    });
    const env = buildSshEnv({ sshKeyPath: hv.hypervisorSshKeyPath });

    options.signal?.throwIfAborted();
    proc = ssh(sshArgs, { stdin: "null", env });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const [stdoutBytes, stderrBytes, status] = await Promise.all([
      readStreamBytes(proc.stdout),
      readStreamBytes(proc.stderr),
      proc.status,
    ]);
    await lease.commit();

    const filter = new StderrTrailerFilter(nonce);
    const outChunks: Uint8Array[] = [];
    const safe = filter.push(stderrBytes);
    if (safe && safe.byteLength > 0) outChunks.push(safe);
    const flushed = filter.flush();
    if (flushed.remainder && flushed.remainder.byteLength > 0) {
      outChunks.push(flushed.remainder);
    }
    const cleanErrLen = outChunks.reduce((n, c) => n + c.byteLength, 0);
    const cleanErr = new Uint8Array(cleanErrLen);
    let offset = 0;
    for (const c of outChunks) {
      cleanErr.set(c, offset);
      offset += c.byteLength;
    }

    const dec = new TextDecoder();
    const stdout = dec.decode(stdoutBytes);
    const stderr = dec.decode(cleanErr);
    if (flushed.trailer.found) {
      return { code: flushed.trailer.code, stdout, stderr };
    }
    return {
      code: status.code !== 0 ? status.code : 255,
      stdout,
      stderr: stderr || `Hypervisor SSH transport failed (exit ${status.code})`,
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    lease.release();
  }
}

/** Create a `VirshRunner` that executes `virsh` on a LAN hypervisor over hardened SSH. */
export function createHypervisorVirshRunner(
  ssh: SshSpawner,
  hv: LibvirtHypervisorConfig,
  options: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  } = {},
): VirshRunner {
  return (args, runOptions) =>
    runHypervisorCommandOverSsh(ssh, hv, "virsh", args, {
      signal: runOptions?.signal,
      knownHostsStore: options.knownHostsStore,
      stateDir: options.stateDir,
    });
}

/** Create a `HypervisorCommandRunner` that executes commands on a LAN hypervisor over hardened SSH. */
export function createHypervisorCommandRunner(
  ssh: SshSpawner,
  hv: LibvirtHypervisorConfig,
  options: {
    readonly knownHostsStore?: KnownHostsStore;
    readonly stateDir?: string;
  } = {},
): HypervisorCommandRunner {
  return (program, args, runOptions) =>
    runHypervisorCommandOverSsh(ssh, hv, program, args, {
      signal: runOptions?.signal,
      knownHostsStore: options.knownHostsStore,
      stateDir: options.stateDir,
    });
}

/**
 * Format canonical OTK ownership metadata XML passed to `virsh metadata --key otk --set`.
 * Libvirt automatically prefixes the root element with the `--key` namespace (`otk:`),
 * storing `<otk:managed xmlns:otk="https://otk.local/ns/compute-target/1" .../>`.
 * Passing `<otk:managed .../>` here would produce malformed `<otk:otk:managed .../>`.
 */
export function formatOtkManagedMetadata(
  instanceID: string,
  installID: string,
): string {
  if (!SAFE_META_ID_PATTERN.test(instanceID)) {
    throw new Error(`Invalid OTK metadata instance ID "${instanceID}"`);
  }
  if (!SAFE_META_ID_PATTERN.test(installID)) {
    throw new Error(`Invalid OTK metadata install ID "${installID}"`);
  }
  return `<managed instance="${instanceID}" install="${installID}"/>`;
}

/** Parse `<otk:managed instance="..." install="..."/>` (or namespace-normalized `<managed .../>`) XML. */
export function parseOtkManagedMetadata(
  xml: string,
): OtkManagedMetadata | undefined {
  const tagMatch = /<(?:otk:)?managed\b([^>]*)\/?>/i.exec(xml);
  if (!tagMatch) return undefined;
  const attrs = tagMatch[1];
  const instanceMatch = /\binstance=(?:"([^"]+)"|'([^']+)')/.exec(attrs);
  const installMatch = /\binstall=(?:"([^"]+)"|'([^']+)')/.exec(attrs);
  const instance = instanceMatch?.[1] ?? instanceMatch?.[2];
  const install = installMatch?.[1] ?? installMatch?.[2];
  if (
    !instance ||
    !install ||
    !SAFE_META_ID_PATTERN.test(instance) ||
    !SAFE_META_ID_PATTERN.test(install)
  ) {
    return undefined;
  }
  return { instance, install };
}

export function parseDomainState(output: string): TargetState {
  const value = output.trim().toLowerCase();
  if (value === "running" || value === "idle") return "running";
  if (value === "shut off" || value === "paused" || value === "pmsuspended") {
    return "stopped";
  }
  if (value === "in shutdown") return "stopping";
  if (value === "crashed" || value === "dying") return "error";
  return "unknown";
}

export function parseDomifaddrOutput(output: string): string | undefined {
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Name") || line.startsWith("---")) continue;
    const match = /\b(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?\b/.exec(line);
    if (!match) continue;
    const ip = match[1];
    if (ip.startsWith("127.")) continue;
    return ip;
  }
  return undefined;
}

export function parseSnapshotListOutput(output: string): TargetSnapshot[] {
  return output.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((name) => ({ name }));
}

export function parseDomuuidOutput(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  try {
    return normalizeLibvirtUuid(trimmed);
  } catch {
    return undefined;
  }
}

export function parseDomainListOutput(output: string): string[] {
  return output.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseDomblklistOutput(output: string): DomainBlockDevice[] {
  const devices: DomainBlockDevice[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("Type") ||
      line.startsWith("Target") ||
      line.startsWith("---")
    ) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const [type, device, target, ...rest] = parts;
    const source = rest.join(" ");
    if (!source || source === "-") continue;
    devices.push({ type, device, target, source });
  }
  return devices;
}

export function isDomainNotFoundError(stderr: string): boolean {
  return /failed to get domain|domain not found|no domain with matching/i.test(
    stderr,
  );
}

async function runVirsh(
  runner: VirshRunner,
  uri: LibvirtUri,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<VirshOutput> {
  return await runner(["-c", uri, ...args], { env: virshEnv(uri), signal });
}

export async function virshDomuuid(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<{
  readonly uuid?: string;
  readonly notFound: boolean;
  readonly error?: string;
}> {
  const res = await runVirsh(runner, uri, ["domuuid", "--", domain], signal);
  if (res.code !== 0) {
    return {
      notFound: isDomainNotFoundError(res.stderr),
      error: res.stderr.trim() || `virsh domuuid exited ${res.code}`,
    };
  }
  return {
    uuid: parseDomuuidOutput(res.stdout),
    notFound: false,
  };
}

export async function virshDomainState(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<{ readonly state: TargetState; readonly detail?: string }> {
  const res = await runVirsh(runner, uri, ["domstate", "--", domain], signal);
  if (res.code !== 0) {
    return {
      state: "error",
      detail: res.stderr.trim() || `virsh domstate exited ${res.code}`,
    };
  }
  return { state: parseDomainState(res.stdout) };
}

export async function virshStartDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await virshDomainState(runner, uri, domain, signal);
  if (current.state === "running") return;
  const res = await runVirsh(runner, uri, ["start", "--", domain], signal);
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh start failed with code ${res.code}`,
    );
  }
}

export async function virshStopDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await virshDomainState(runner, uri, domain, signal);
  if (current.state === "stopped") return;
  const res = await runVirsh(runner, uri, ["shutdown", "--", domain], signal);
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh shutdown failed with code ${res.code}`,
    );
  }
}

export async function virshDestroyDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runVirsh(runner, uri, ["destroy", "--", domain], signal);
  if (
    res.code !== 0 &&
    !/domain is not running/i.test(res.stderr) &&
    !isDomainNotFoundError(res.stderr)
  ) {
    throw new Error(
      res.stderr.trim() || `virsh destroy failed with code ${res.code}`,
    );
  }
}

export type VirshUndefineFlag =
  | "--nvram"
  | "--snapshots-metadata"
  | "--checkpoints-metadata"
  | "--managed-save";

/** Return true when `virsh undefine` failed because a UEFI/OVMF domain requires `--nvram`. */
export function isUndefineNvramError(stderr: string): boolean {
  return /nvram|varstore/i.test(stderr);
}

/** Return true when `virsh undefine` failed because the inactive domain still has snapshot metadata. */
export function isUndefineSnapshotsError(stderr: string): boolean {
  return /(?:cannot delete inactive domain with|refusing to undefine while)\s+\d+\s+snapshots?\b|cannot undefine .*?\bsnapshots?\b/i
    .test(stderr);
}

/** Return true when `virsh undefine` failed because the inactive domain still has checkpoint metadata. */
export function isUndefineCheckpointsError(stderr: string): boolean {
  return /(?:cannot delete inactive domain with|refusing to undefine while)\s+\d+\s+checkpoints?\b|cannot undefine .*?\bcheckpoints?\b/i
    .test(stderr);
}

/** Return true when `virsh undefine` failed because the domain still has a managed save image. */
export function isUndefineManagedSaveError(stderr: string): boolean {
  return /managed save/i.test(stderr);
}

/** Return the additional `virsh undefine` flags required by a libvirt undefine rejection stderr. */
export function undefineRetryFlagsForError(
  stderr: string,
): VirshUndefineFlag[] {
  const flags: VirshUndefineFlag[] = [];
  if (isUndefineSnapshotsError(stderr)) {
    flags.push("--snapshots-metadata");
  }
  if (isUndefineCheckpointsError(stderr)) {
    flags.push("--checkpoints-metadata");
  }
  if (isUndefineManagedSaveError(stderr)) {
    flags.push("--managed-save");
  }
  if (isUndefineNvramError(stderr)) {
    flags.push("--nvram");
  }
  return flags;
}

/** Build `virsh undefine` arguments with the requested metadata/state flags and never `--remove-all-storage`. */
export function buildVirshUndefineArgs(
  domain: string,
  flags: readonly VirshUndefineFlag[] = [],
): string[] {
  const uniqueFlags: VirshUndefineFlag[] = [];
  for (const flag of flags) {
    if (!uniqueFlags.includes(flag)) {
      uniqueFlags.push(flag);
    }
  }
  return ["undefine", ...uniqueFlags, "--", domain];
}

/**
 * Undefine a domain WITHOUT `--remove-all-storage` so backing images can never be deleted.
 * Progressively retries with required metadata/state flags (`--snapshots-metadata`,
 * `--checkpoints-metadata`, `--managed-save`, `--nvram`) while accumulating flags across
 * retries so domains with combined state (e.g. snapshots + UEFI NVRAM) undefine cleanly.
 */
export async function virshUndefineDomain(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<void> {
  const flags: VirshUndefineFlag[] = [];
  while (true) {
    const res = await runVirsh(
      runner,
      uri,
      buildVirshUndefineArgs(domain, flags),
      signal,
    );
    if (res.code === 0 || isDomainNotFoundError(res.stderr)) {
      return;
    }
    const nextFlags = undefineRetryFlagsForError(res.stderr).filter((flag) =>
      !flags.includes(flag)
    );
    if (nextFlags.length === 0) {
      throw new Error(
        res.stderr.trim() || `virsh undefine failed with code ${res.code}`,
      );
    }
    flags.push(...nextFlags);
  }
}

export async function virshDiscoverAddress(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  for (const source of ["agent", "lease", "arp"] as const) {
    const res = await runVirsh(
      runner,
      uri,
      ["domifaddr", "--source", source, "--", domain],
      signal,
    );
    if (res.code !== 0) continue;
    const ip = parseDomifaddrOutput(res.stdout);
    if (ip) return ip;
  }
  return undefined;
}

export async function virshListDomains(
  runner: VirshRunner,
  uri: LibvirtUri,
  signal?: AbortSignal,
): Promise<string[]> {
  const res = await runVirsh(runner, uri, ["list", "--all", "--name"], signal);
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh list failed with code ${res.code}`,
    );
  }
  return parseDomainListOutput(res.stdout);
}

export async function virshDomblklist(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<DomainBlockDevice[]> {
  const res = await runVirsh(
    runner,
    uri,
    ["domblklist", "--domain", domain, "--details"],
    signal,
  );
  if (res.code !== 0) {
    return [];
  }
  return parseDomblklistOutput(res.stdout);
}

export async function virshSetOtkMetadata(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  instanceID: string,
  installID: string,
  signal?: AbortSignal,
): Promise<void> {
  const xml = formatOtkManagedMetadata(instanceID, installID);
  const res = await runVirsh(
    runner,
    uri,
    [
      "metadata",
      "--domain",
      domain,
      "--uri",
      OTK_METADATA_URI,
      "--key",
      OTK_METADATA_KEY,
      "--config",
      "--set",
      xml,
    ],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh metadata --set failed with code ${res.code}`,
    );
  }
}

export async function virshGetOtkMetadata(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<OtkManagedMetadata | undefined> {
  for (const extra of [["--config"], []] as const) {
    const res = await runVirsh(
      runner,
      uri,
      [
        "metadata",
        "--domain",
        domain,
        "--uri",
        OTK_METADATA_URI,
        "--key",
        OTK_METADATA_KEY,
        ...extra,
      ],
      signal,
    );
    if (res.code === 0) {
      const parsed = parseOtkManagedMetadata(res.stdout);
      if (parsed) return parsed;
    }
  }
  return undefined;
}

export async function virshListSnapshots(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  signal?: AbortSignal,
): Promise<TargetSnapshot[]> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-list", "--domain", domain, "--name"],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-list failed with code ${res.code}`,
    );
  }
  return parseSnapshotListOutput(res.stdout);
}

export async function virshCreateSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<TargetSnapshot> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-create-as", "--domain", domain, "--name", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() ||
        `virsh snapshot-create-as failed with code ${res.code}`,
    );
  }
  return { name };
}

export async function virshRevertSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-revert", "--domain", domain, "--snapshotname", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-revert failed with code ${res.code}`,
    );
  }
}

export async function virshDeleteSnapshot(
  runner: VirshRunner,
  uri: LibvirtUri,
  domain: string,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await runVirsh(
    runner,
    uri,
    ["snapshot-delete", "--domain", domain, "--snapshotname", name],
    signal,
  );
  if (res.code !== 0) {
    throw new Error(
      res.stderr.trim() || `virsh snapshot-delete failed with code ${res.code}`,
    );
  }
}

/** Safely remove a single tracked overlay file locally, verifying realpath containment
 *  strictly inside `storageDir` before unlinking (never deleting base backing images). */
export async function defaultRemoveLocalOverlayFile(
  storageDir: string,
  filePath: string,
): Promise<void> {
  const normalizedPath = assertPathStrictlyInsideDir(storageDir, filePath);
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(normalizedPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  if (info.isDirectory) {
    throw new Error(
      `Refusing to unlink directory overlay path "${normalizedPath}"`,
    );
  }
  const realRoot = await Deno.realPath(storageDir);
  const realParent = await Deno.realPath(dirname(normalizedPath));
  const normRoot = normalize(realRoot).replace(/\/+$/, "");
  const normParent = normalize(realParent).replace(/\/+$/, "");
  if (normParent !== normRoot && !normParent.startsWith(`${normRoot}/`)) {
    throw new Error(
      `Overlay path "${normalizedPath}" resolves outside storageDir "${storageDir}"`,
    );
  }
  try {
    await Deno.remove(normalizedPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  // Best-effort remove empty per-instance overlay subdirectory if different from storageDir.
  const parent = dirname(normalizedPath);
  if (
    normalize(parent).replace(/\/+$/, "") !==
      normalize(storageDir).replace(/\/+$/, "")
  ) {
    await Deno.remove(parent).catch(() => {});
  }
}
