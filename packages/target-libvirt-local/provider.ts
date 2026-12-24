// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { join, normalize } from "@std/path";
import {
  rejectUnsupportedForkOverrides,
  TargetError,
  type TargetExecEvent,
  type TargetExecInput,
  type TargetManagedInstance,
  type TargetMode,
  type TargetPoolCapability,
  type TargetPoolForkInput,
  type TargetPoolForkResult,
  type TargetProvider,
  type TargetPullEvent,
  type TargetPullInput,
  type TargetRecord,
  type TargetStatus,
  type TargetSyncInput,
  type TargetSyncResult,
} from "@otk/target-contract";
import {
  defaultSshSpawner,
  type KnownHostsStore,
  sharedKnownHostsStore,
  sshExec,
  sshPull,
  type SshSpawner,
  sshSync,
  type SshTargetConnection,
  validateWorkspacePath,
} from "@otk/target-ssh-core";
import {
  assertPathStrictlyInsideDir,
  extractHypervisorConfig,
  isPathStrictlyInsideDir,
  LIBVIRT_LOCAL_DESCRIPTOR,
  type LibvirtCloneStrategy,
  type LibvirtHypervisorConfig,
  type LibvirtPoolConfig,
  type LibvirtTargetConfig,
  type LibvirtUri,
  normalizeLibvirtUuid,
  publicLibvirtTargetConfig,
  validateLibvirtDomainName,
  validateLibvirtPoolConfig,
  validateLibvirtTargetConfig,
  validateStorageDir,
} from "./config.ts";
import {
  discoverLibvirtPresets,
  type LibvirtDiscoveryPorts,
} from "./discover.ts";
import {
  createHypervisorCommandRunner,
  createHypervisorVirshRunner,
  defaultLocalCommandRunner,
  defaultRemoveLocalOverlayFile,
  defaultVirshRunner,
  type HypervisorCommandRunner,
  virshCreateSnapshot,
  virshDeleteSnapshot,
  virshDestroyDomain,
  virshDiscoverAddress,
  virshDomainState,
  virshDomblklist,
  virshDomuuid,
  virshEnv,
  virshGetOtkMetadata,
  virshListDomains,
  virshListSnapshots,
  virshRevertSnapshot,
  type VirshRunner,
  virshSetOtkMetadata,
  virshStartDomain,
  virshStopDomain,
  virshUndefineDomain,
} from "./virsh.ts";

export interface LibvirtProviderPorts extends LibvirtDiscoveryPorts {
  readonly virsh?: VirshRunner;
  readonly ssh?: SshSpawner;
  readonly hypervisorSsh?: SshSpawner;
  readonly commandRunner?: HypervisorCommandRunner;
  readonly removeOverlayFile?: (
    storageDir: string,
    filePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly knownHostsStore?: KnownHostsStore;
  readonly stateDir?: string;
  readonly ipDiscoveryAttempts?: number;
  readonly ipDiscoveryDelayMs?: number;
}

interface LibvirtDestroyMeta {
  readonly uri: LibvirtUri;
  readonly uuid: string;
  readonly domain: string;
  readonly overlayPaths: readonly string[];
  readonly storageDir: string;
  readonly installID: string;
  readonly instanceID: string;
  readonly cloneStrategy?: LibvirtCloneStrategy;
  readonly hypervisor?: LibvirtHypervisorConfig;
}

interface UvmForkResult {
  readonly overlayPaths: readonly string[];
  readonly ip?: string;
  readonly uuid?: string;
}

const SAFE_DISK_TARGET_PATTERN = /^[A-Za-z0-9._-]+$/;
const DEFAULT_IP_DISCOVERY_ATTEMPTS = 15;
const DEFAULT_IP_DISCOVERY_DELAY_MS = 500;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pinIdentityKey(cfg: {
  readonly uri: LibvirtUri;
  readonly domain: string;
  readonly hypervisorHost?: string;
  readonly hypervisorPort?: number;
  readonly hypervisorSshUser?: string;
}): string {
  return [
    cfg.hypervisorHost ?? "local",
    String(cfg.hypervisorPort ?? 22),
    cfg.hypervisorSshUser ?? "",
    cfg.uri,
    cfg.domain,
  ].join("\0");
}

function cloneDomainNameFor(instanceID: string): string {
  return validateLibvirtDomainName(`otk-${instanceID}`, "domain");
}

export function parseUvmForkResult(stdout: string): UvmForkResult {
  const trimmed = stdout.trim();
  if (!trimmed) return { overlayPaths: [] };
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = parseJson(line) as Record<string, unknown>;
      const paths: string[] = [];
      for (const key of ["overlayPaths", "overlays", "disks"] as const) {
        const val = parsed[key];
        if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === "string" && item.trim()) {
              paths.push(item.trim());
            }
          }
        }
      }
      const ip = typeof parsed.ip === "string" && parsed.ip.trim()
        ? parsed.ip.trim()
        : undefined;
      let uuid: string | undefined;
      if (typeof parsed.uuid === "string" && parsed.uuid.trim()) {
        try {
          uuid = normalizeLibvirtUuid(parsed.uuid);
        } catch {
          // Ignore malformed UUID in advisory output; virsh domuuid verifies authoritatively.
        }
      }
      return {
        overlayPaths: paths,
        ...(ip ? { ip } : {}),
        ...(uuid ? { uuid } : {}),
      };
    } catch {
      continue;
    }
  }
  return { overlayPaths: [] };
}

function parseDestroyMeta(
  raw: Readonly<Record<string, unknown>>,
): LibvirtDestroyMeta {
  const uriRaw = typeof raw.uri === "string" ? raw.uri.trim() : "";
  if (uriRaw !== "qemu:///session" && uriRaw !== "qemu:///system") {
    throw new TargetError(
      "invalid_destroy_meta",
      "Invalid libvirt destroy metadata URI",
      { status: 400 },
    );
  }
  const uuidRaw = typeof raw.uuid === "string" ? raw.uuid : "";
  let uuid: string;
  try {
    uuid = normalizeLibvirtUuid(uuidRaw);
  } catch {
    throw new TargetError(
      "invalid_destroy_meta",
      "Invalid libvirt destroy metadata UUID",
      { status: 400 },
    );
  }
  const domainRaw = typeof raw.domain === "string" ? raw.domain.trim() : "";
  let domain: string;
  try {
    domain = validateLibvirtDomainName(domainRaw, "domain");
  } catch {
    throw new TargetError(
      "invalid_destroy_meta",
      "Invalid libvirt destroy metadata domain",
      { status: 400 },
    );
  }
  const storageDirRaw = typeof raw.storageDir === "string"
    ? raw.storageDir.trim()
    : "";
  let storageDir: string;
  try {
    storageDir = validateStorageDir(storageDirRaw);
  } catch {
    throw new TargetError(
      "invalid_destroy_meta",
      "Invalid libvirt destroy metadata storageDir",
      { status: 400 },
    );
  }
  const instanceID = typeof raw.instanceID === "string"
    ? raw.instanceID.trim()
    : "";
  const installID = typeof raw.installID === "string"
    ? raw.installID.trim()
    : "";
  if (!instanceID || !installID) {
    throw new TargetError(
      "invalid_destroy_meta",
      "Missing OTK instance or install ownership metadata",
      { status: 400 },
    );
  }
  const rawPaths = Array.isArray(raw.overlayPaths) ? raw.overlayPaths : [];
  const overlayPaths: string[] = [];
  for (const item of rawPaths) {
    if (typeof item !== "string") {
      throw new TargetError(
        "unsafe_storage_path",
        "Refusing to touch non-string overlay path",
        { status: 400 },
      );
    }
    overlayPaths.push(assertPathStrictlyInsideDir(storageDir, item));
  }
  const cloneStrategy: LibvirtCloneStrategy | undefined =
    raw.cloneStrategy === "uvm-fork" || raw.cloneStrategy === "virt-clone"
      ? raw.cloneStrategy
      : undefined;
  const hypervisor = extractHypervisorConfig(raw);
  return {
    uri: uriRaw,
    uuid,
    domain,
    overlayPaths,
    storageDir,
    installID,
    instanceID,
    ...(cloneStrategy ? { cloneStrategy } : {}),
    ...(hypervisor ? { hypervisor } : {}),
  };
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Write the schema-1 ark-user-vms evidence manifest required by local `uvm-cleanup`. */
export async function ensureLocalUvmEvidence(input: {
  readonly home?: string;
  readonly stateDir?: string;
  readonly domain: string;
  readonly uuid: string;
  readonly instanceID: string;
  readonly installID: string;
}): Promise<void> {
  if (!input.home || !input.stateDir) return;
  const receiptsDir = join(input.stateDir, "target-uvm-receipts");
  await Deno.mkdir(receiptsDir, { recursive: true, mode: 0o700 });
  const receiptPath = join(receiptsDir, `${input.domain}-${input.uuid}.json`);
  const receiptBody = JSON.stringify({
    domain: input.domain,
    uuid: input.uuid,
    instanceID: input.instanceID,
    installID: input.installID,
    retiredAt: new Date().toISOString(),
  }) + "\n";
  const receiptBytes = new TextEncoder().encode(receiptBody);
  await Deno.writeFile(receiptPath, receiptBytes, { mode: 0o600 });
  const hash = await sha256Hex(receiptBytes);

  const evidenceDir = join(
    input.home,
    ".local",
    "share",
    "ark-user-vms",
    "evidence",
  );
  await Deno.mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(evidenceDir, `${input.domain}.json`);
  const manifest = JSON.stringify({
    schema: 1,
    uuid: input.uuid,
    files: { [receiptPath]: hash },
    project_logout_complete: true,
  }) + "\n";
  await Deno.writeTextFile(manifestPath, manifest, { mode: 0o600 });
}

/** Local and LAN libvirt (`qemu:///session` and `qemu:///system`) compute target and pool provider. */
export class LibvirtLocalProvider implements TargetProvider {
  readonly kind = "libvirt-local";
  readonly descriptor = LIBVIRT_LOCAL_DESCRIPTOR;
  readonly discover: NonNullable<TargetProvider["discover"]>;
  readonly #localVirsh: VirshRunner;
  readonly #ssh: SshSpawner;
  readonly #hypervisorSsh: SshSpawner;
  readonly #localCommandRunner: HypervisorCommandRunner;
  readonly #removeLocalOverlayFile: (
    storageDir: string,
    filePath: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly #knownHostsStore?: KnownHostsStore;
  readonly #stateDir?: string;
  readonly #ipDiscoveryAttempts: number;
  readonly #ipDiscoveryDelayMs: number;
  readonly #pinnedUuids = new Map<string, string>();

  constructor(ports: LibvirtProviderPorts = {}) {
    this.discover = (options) => discoverLibvirtPresets(ports, options);
    this.#localVirsh = ports.virsh ?? defaultVirshRunner;
    this.#ssh = ports.ssh ?? defaultSshSpawner;
    this.#hypervisorSsh = ports.hypervisorSsh ?? this.#ssh;
    this.#localCommandRunner = ports.commandRunner ?? defaultLocalCommandRunner;
    this.#removeLocalOverlayFile = ports.removeOverlayFile ??
      ((storageDir, filePath) =>
        defaultRemoveLocalOverlayFile(storageDir, filePath));
    this.#knownHostsStore = ports.knownHostsStore;
    this.#stateDir = ports.stateDir;
    this.#ipDiscoveryAttempts = ports.ipDiscoveryAttempts ??
      DEFAULT_IP_DISCOVERY_ATTEMPTS;
    this.#ipDiscoveryDelayMs = ports.ipDiscoveryDelayMs ??
      DEFAULT_IP_DISCOVERY_DELAY_MS;
  }

  #virshFor(hypervisor?: LibvirtHypervisorConfig): VirshRunner {
    if (!hypervisor) return this.#localVirsh;
    return createHypervisorVirshRunner(this.#hypervisorSsh, hypervisor, {
      knownHostsStore: this.#knownHostsStore,
      stateDir: this.#stateDir,
    });
  }

  #commandRunnerFor(
    hypervisor?: LibvirtHypervisorConfig,
  ): HypervisorCommandRunner {
    if (!hypervisor) return this.#localCommandRunner;
    return createHypervisorCommandRunner(this.#hypervisorSsh, hypervisor, {
      knownHostsStore: this.#knownHostsStore,
      stateDir: this.#stateDir,
    });
  }

  async #removeOverlayFile(
    storageDir: string,
    filePath: string,
    hypervisor?: LibvirtHypervisorConfig,
    signal?: AbortSignal,
  ): Promise<void> {
    const safePath = assertPathStrictlyInsideDir(storageDir, filePath);
    if (!hypervisor) {
      await this.#removeLocalOverlayFile(storageDir, safePath, signal);
      return;
    }
    const runner = this.#commandRunnerFor(hypervisor);
    // Remote canonical-path containment check before unlinking single file; never rm -rf.
    const safeUnlinkScript = [
      'root="$1"',
      'target="$2"',
      '[ ! -e "$target" ] && [ ! -L "$target" ] && exit 0',
      '[ -d "$target" ] && [ ! -L "$target" ] && exit 2',
      'real_root=$(cd -- "$root" && pwd -P) || exit 3',
      'parent=$(dirname -- "$target")',
      'real_parent=$(cd -- "$parent" && pwd -P) || exit 4',
      'case "$real_parent" in',
      '  "$real_root"|"$real_root"/*) ;;',
      "  *) exit 5 ;;",
      "esac",
      'rm -f -- "$target" || exit $?',
      'if [ "$real_parent" != "$real_root" ]; then rmdir -- "$parent" 2>/dev/null || true; fi',
    ].join("\n");
    const res = await runner(
      "/bin/sh",
      ["-c", safeUnlinkScript, "--", storageDir, safePath],
      { signal },
    );
    if (res.code !== 0) {
      throw new TargetError(
        "storage_cleanup_failed",
        "Failed to safely remove tracked libvirt overlay disk",
        {
          status: 500,
          cause: new Error(res.stderr.trim() || `exit ${res.code}`),
        },
      );
    }
  }

  async #verifyDomainUuid(
    cfg: LibvirtTargetConfig,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const hv = extractHypervisorConfig(cfg);
    const runner = this.#virshFor(hv);
    const key = pinIdentityKey(cfg);
    const expected = cfg.domainUuid ?? this.#pinnedUuids.get(key);
    let lookup: Awaited<ReturnType<typeof virshDomuuid>>;
    try {
      lookup = await virshDomuuid(runner, cfg.uri, cfg.domain, signal);
    } catch {
      return expected;
    }
    if (lookup.uuid) {
      if (expected && lookup.uuid !== expected) {
        throw new TargetError(
          "uuid_mismatch",
          "Target domain UUID does not match pinned domain identity",
          {
            status: 409,
            cause: new Error(
              `Expected UUID ${expected} for domain "${cfg.domain}", got ${lookup.uuid}`,
            ),
          },
        );
      }
      if (!expected) {
        this.#pinnedUuids.set(key, lookup.uuid);
      }
      return lookup.uuid;
    }
    return expected;
  }

  async validateConfig(
    config: Readonly<Record<string, unknown>>,
    options?: {
      readonly existing?: Readonly<Record<string, unknown>>;
      readonly mode?: TargetMode;
      readonly signal?: AbortSignal;
    },
  ): Promise<Readonly<Record<string, unknown>>> {
    const mode: TargetMode = options?.mode ??
      (config.baseDomain !== undefined && config.domain === undefined
        ? "pool"
        : "static");
    if (mode === "pool") {
      return validateLibvirtPoolConfig(config);
    }

    const validated = validateLibvirtTargetConfig(config);
    let pinnedUuid = validated.domainUuid;

    // Carry forward existing pinned UUID when domain/URI/hypervisor identity is unchanged.
    if (!pinnedUuid && options?.existing) {
      try {
        const prev = validateLibvirtTargetConfig(options.existing);
        if (
          prev.domainUuid && pinIdentityKey(prev) === pinIdentityKey(validated)
        ) {
          pinnedUuid = prev.domainUuid;
        }
      } catch {
        // Ignore unparseable legacy existing config.
      }
    }

    // Lazily query virsh domuuid when reachable; verify against pinned UUID if present.
    const hv = extractHypervisorConfig(validated);
    const runner = this.#virshFor(hv);
    try {
      const lookup = await virshDomuuid(
        runner,
        validated.uri,
        validated.domain,
        options?.signal,
      );
      if (lookup.uuid) {
        if (pinnedUuid && lookup.uuid !== pinnedUuid) {
          throw new TargetError(
            "uuid_mismatch",
            "Target domain UUID does not match pinned domain identity",
            {
              status: 409,
              cause: new Error(
                `Expected UUID ${pinnedUuid} for domain "${validated.domain}", got ${lookup.uuid}`,
              ),
            },
          );
        }
        pinnedUuid = lookup.uuid;
        this.#pinnedUuids.set(pinIdentityKey(validated), lookup.uuid);
      }
    } catch (error) {
      if (error instanceof TargetError) throw error;
      // Offline / virsh unavailable at save time: lazily pin on first runtime contact.
    }

    return pinnedUuid ? { ...validated, domainUuid: pinnedUuid } : validated;
  }

  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicLibvirtTargetConfig(config);
  }

  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    const raw = typeof config.workspace === "string"
      ? config.workspace.trim()
      : "";
    if (!raw) {
      throw new Error("workspace must be an absolute path inside the guest");
    }
    return validateWorkspacePath(raw);
  }

  async #resolveHost(
    cfg: LibvirtTargetConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    if (cfg.host) return cfg.host;
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    const ip = await virshDiscoverAddress(runner, cfg.uri, cfg.domain, signal);
    if (!ip) {
      throw new Error(
        `Could not discover IP address for libvirt domain "${cfg.domain}" (ensure the VM is running or configure host explicitly)`,
      );
    }
    return ip;
  }

  async status(
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<TargetStatus> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    const { state, detail } = await virshDomainState(
      runner,
      cfg.uri,
      cfg.domain,
      signal,
    );
    let address = cfg.host;
    if (!address && state === "running") {
      address = await virshDiscoverAddress(runner, cfg.uri, cfg.domain, signal);
    }
    return {
      id: target.id,
      state,
      workspace: cfg.workspace,
      ...(address ? { address } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  async start(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    await virshStartDomain(runner, cfg.uri, cfg.domain, signal);
  }

  async stop(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    await virshStopDomain(runner, cfg.uri, cfg.domain, signal);
  }

  #sshConnection(
    target: TargetRecord,
    cfg: LibvirtTargetConfig,
    host: string,
  ): SshTargetConnection {
    return {
      host,
      sshUser: cfg.sshUser,
      workspace: cfg.workspace,
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.sshKeyPath ? { sshKeyPath: cfg.sshKeyPath } : {}),
      ...(cfg.knownHosts ? { knownHosts: cfg.knownHosts } : {}),
      ...(this.#stateDir ? { stateDir: this.#stateDir } : {}),
      targetKey: target.id,
    };
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, input.signal);
    const host = await this.#resolveHost(cfg, input.signal);
    yield* sshExec(
      this.#ssh,
      this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, input.signal);
    const host = await this.#resolveHost(cfg, input.signal);
    return await sshSync(
      this.#ssh,
      this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await this.#verifyDomainUuid(cfg, input.signal);
    const host = await this.#resolveHost(cfg, input.signal);
    yield* sshPull(
      this.#ssh,
      this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  readonly snapshots: NonNullable<TargetProvider["snapshots"]> = {
    list: async (target: TargetRecord, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      await this.#verifyDomainUuid(cfg, signal);
      return await virshListSnapshots(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        cfg.domain,
        signal,
      );
    },
    create: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      await this.#verifyDomainUuid(cfg, signal);
      return await virshCreateSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
    revert: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      await this.#verifyDomainUuid(cfg, signal);
      await virshRevertSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
    delete: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      await this.#verifyDomainUuid(cfg, signal);
      await virshDeleteSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
  };

  async #cloneDomain(
    poolCfg: LibvirtPoolConfig,
    cloneDomain: string,
    instanceID: string,
    signal?: AbortSignal,
  ): Promise<UvmForkResult> {
    const hv = extractHypervisorConfig(poolCfg);
    const virsh = this.#virshFor(hv);
    const runner = this.#commandRunnerFor(hv);
    const localEnv = hv ? undefined : virshEnv(poolCfg.uri);

    if (poolCfg.cloneStrategy === "virt-clone") {
      const instanceDir = assertPathStrictlyInsideDir(
        poolCfg.storageDir,
        join(poolCfg.storageDir, instanceID),
      );
      // Ensure per-instance overlay directory exists inside storageDir.
      if (!hv && this.#localCommandRunner === defaultLocalCommandRunner) {
        await Deno.mkdir(instanceDir, { recursive: true, mode: 0o700 });
      } else {
        const mk = await runner("mkdir", ["-p", "--", instanceDir], {
          env: localEnv,
          signal,
        });
        if (mk.code !== 0) {
          throw new Error(
            mk.stderr.trim() ||
              `Failed to create overlay directory (${mk.code})`,
          );
        }
      }

      const baseBlocks = await virshDomblklist(
        virsh,
        poolCfg.uri,
        poolCfg.baseDomain,
        signal,
      );
      const diskBlocks = baseBlocks.filter((blk) =>
        blk.device === "disk" && blk.type === "file"
      );
      const overlayPaths: string[] = [];
      if (diskBlocks.length > 0) {
        for (let i = 0; i < diskBlocks.length; i++) {
          const targetName = SAFE_DISK_TARGET_PATTERN.test(diskBlocks[i].target)
            ? diskBlocks[i].target
            : `disk${i}`;
          overlayPaths.push(
            assertPathStrictlyInsideDir(
              poolCfg.storageDir,
              join(instanceDir, `${targetName}.qcow2`),
            ),
          );
        }
      } else {
        overlayPaths.push(
          assertPathStrictlyInsideDir(
            poolCfg.storageDir,
            join(instanceDir, "disk0.qcow2"),
          ),
        );
      }

      const cloneArgs = [
        "--connect",
        poolCfg.uri,
        "--original",
        poolCfg.baseDomain,
        "--name",
        cloneDomain,
        ...overlayPaths.flatMap((file) => ["--file", file]),
      ];
      const res = await runner("virt-clone", cloneArgs, {
        env: localEnv,
        signal,
      });
      if (res.code !== 0) {
        throw new Error(
          res.stderr.trim() || `virt-clone failed with code ${res.code}`,
        );
      }
      return { overlayPaths };
    }

    // Strategy: uvm-fork (`uvm-fork <base_dir> <fork_name>`).
    const res = await runner(
      "uvm-fork",
      [poolCfg.baseDomain, cloneDomain],
      { env: localEnv, signal },
    );
    if (res.code !== 0) {
      throw new Error(
        res.stderr.trim() || `uvm-fork failed with code ${res.code}`,
      );
    }

    const parsed = parseUvmForkResult(res.stdout);
    const tracked = new Set<string>();
    for (const candidate of parsed.overlayPaths) {
      if (isPathStrictlyInsideDir(poolCfg.storageDir, candidate)) {
        tracked.add(normalize(candidate).replace(/\/+$/, ""));
      }
    }
    const cloneBlocks = await virshDomblklist(
      virsh,
      poolCfg.uri,
      cloneDomain,
      signal,
    );
    for (const blk of cloneBlocks) {
      if (
        blk.device === "disk" &&
        isPathStrictlyInsideDir(poolCfg.storageDir, blk.source)
      ) {
        tracked.add(normalize(blk.source).replace(/\/+$/, ""));
      }
    }
    return {
      overlayPaths: [...tracked],
      ...(parsed.ip ? { ip: parsed.ip } : {}),
      ...(parsed.uuid ? { uuid: parsed.uuid } : {}),
    };
  }

  async #cleanupFailedFork(
    poolCfg: LibvirtPoolConfig,
    cloneDomain: string,
    overlayPaths: readonly string[],
  ): Promise<void> {
    const hv = extractHypervisorConfig(poolCfg);
    const virsh = this.#virshFor(hv);
    if (poolCfg.cloneStrategy === "uvm-fork") {
      const runner = this.#commandRunnerFor(hv);
      const localEnv = hv ? undefined : virshEnv(poolCfg.uri);
      const res = await runner("uvm-cleanup", [cloneDomain], {
        env: localEnv,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (res.code === 0) return;
    }
    await virshDestroyDomain(virsh, poolCfg.uri, cloneDomain).catch(() => {});
    await virshUndefineDomain(virsh, poolCfg.uri, cloneDomain).catch(() => {});
    for (const filePath of overlayPaths) {
      if (isPathStrictlyInsideDir(poolCfg.storageDir, filePath)) {
        await this.#removeOverlayFile(poolCfg.storageDir, filePath, hv).catch(
          () => {},
        );
      }
    }
  }

  readonly pool: TargetPoolCapability = {
    fork: async (
      pool: TargetRecord,
      input: TargetPoolForkInput,
      signal?: AbortSignal,
    ): Promise<TargetPoolForkResult> => {
      rejectUnsupportedForkOverrides(pool.provider, input.overrides);
      const poolCfg = validateLibvirtPoolConfig(pool.config);
      const hv = extractHypervisorConfig(poolCfg);
      const virsh = this.#virshFor(hv);
      const cloneDomain = cloneDomainNameFor(input.instanceID);
      let overlayPaths: string[] = [];
      let cloned = false;

      try {
        const cloneResult = await this.#cloneDomain(
          poolCfg,
          cloneDomain,
          input.instanceID,
          signal,
        );
        overlayPaths = [...cloneResult.overlayPaths];
        cloned = true;

        await virshSetOtkMetadata(
          virsh,
          poolCfg.uri,
          cloneDomain,
          input.instanceID,
          input.installID,
          signal,
        );

        await virshStartDomain(virsh, poolCfg.uri, cloneDomain, signal);

        const uuidLookup = await virshDomuuid(
          virsh,
          poolCfg.uri,
          cloneDomain,
          signal,
        );
        if (!uuidLookup.uuid) {
          throw new Error(
            uuidLookup.error ||
              `Failed to resolve UUID for cloned domain "${cloneDomain}"`,
          );
        }
        const uuid = uuidLookup.uuid;

        let address: string | undefined = cloneResult.ip;
        if (!address) {
          const attempts = Math.max(1, this.#ipDiscoveryAttempts);
          for (let attempt = 0; attempt < attempts; attempt++) {
            address = await virshDiscoverAddress(
              virsh,
              poolCfg.uri,
              cloneDomain,
              signal,
            );
            if (address) break;
            if (attempt + 1 < attempts) {
              await sleepWithAbort(this.#ipDiscoveryDelayMs, signal);
            }
          }
        }

        const hypervisorFields = hv ? { ...hv } : {};
        const forkConfig: LibvirtTargetConfig = {
          uri: poolCfg.uri,
          domain: cloneDomain,
          domainUuid: uuid,
          sshUser: poolCfg.sshUser,
          workspace: poolCfg.workspace,
          ...(address ? { host: address } : {}),
          ...(poolCfg.port !== undefined ? { port: poolCfg.port } : {}),
          ...(poolCfg.sshKeyPath ? { sshKeyPath: poolCfg.sshKeyPath } : {}),
          ...hypervisorFields,
        };
        this.#pinnedUuids.set(pinIdentityKey(forkConfig), uuid);

        const destroyMeta: Record<string, unknown> = {
          provider: this.kind,
          uri: poolCfg.uri,
          uuid,
          domain: cloneDomain,
          overlayPaths: [...overlayPaths],
          storageDir: poolCfg.storageDir,
          installID: input.installID,
          instanceID: input.instanceID,
          cloneStrategy: poolCfg.cloneStrategy,
          ...hypervisorFields,
        };

        return {
          externalRef: uuid,
          config: forkConfig,
          destroyMeta,
        };
      } catch (error) {
        if (cloned) {
          await this.#cleanupFailedFork(poolCfg, cloneDomain, overlayPaths);
        }
        throw error;
      }
    },

    destroy: async (
      destroyMeta: Readonly<Record<string, unknown>>,
      externalRef: string,
      signal?: AbortSignal,
    ): Promise<void> => {
      const meta = parseDestroyMeta(destroyMeta);
      if (externalRef) {
        let normalizedRef: string;
        try {
          normalizedRef = normalizeLibvirtUuid(externalRef);
        } catch {
          throw new TargetError(
            "destroy_mismatch",
            "Refusing to destroy libvirt domain: invalid external reference UUID",
            { status: 409 },
          );
        }
        if (normalizedRef !== meta.uuid) {
          throw new TargetError(
            "destroy_mismatch",
            "Refusing to destroy libvirt domain: external reference does not match metadata UUID",
            { status: 409 },
          );
        }
      }

      const virsh = this.#virshFor(meta.hypervisor);
      const uuidLookup = await virshDomuuid(
        virsh,
        meta.uri,
        meta.domain,
        signal,
      );

      if (!uuidLookup.notFound) {
        if (!uuidLookup.uuid) {
          throw new TargetError(
            "uuid_lookup_failed",
            "Could not verify libvirt domain UUID before destroy",
            {
              status: 500,
              cause: new Error(uuidLookup.error ?? "missing domain UUID"),
            },
          );
        }
        if (uuidLookup.uuid !== meta.uuid) {
          throw new TargetError(
            "uuid_mismatch",
            "Refusing to destroy libvirt domain: live UUID does not match OTK record",
            {
              status: 409,
              cause: new Error(
                `Expected UUID ${meta.uuid} for "${meta.domain}", found ${uuidLookup.uuid}`,
              ),
            },
          );
        }

        const liveMeta = await virshGetOtkMetadata(
          virsh,
          meta.uri,
          meta.domain,
          signal,
        );
        if (
          !liveMeta ||
          liveMeta.instance !== meta.instanceID ||
          liveMeta.install !== meta.installID
        ) {
          throw new TargetError(
            "ownership_mismatch",
            "Refusing to destroy libvirt domain without matching OTK ownership metadata",
            {
              status: 409,
              cause: new Error(
                `Domain "${meta.domain}" metadata ${
                  JSON.stringify(liveMeta)
                } does not match expected instance=${meta.instanceID} install=${meta.installID}`,
              ),
            },
          );
        }

        let cleanedViaUvm = false;
        if (meta.cloneStrategy === "uvm-fork") {
          const runner = this.#commandRunnerFor(meta.hypervisor);
          const localEnv = meta.hypervisor ? undefined : virshEnv(meta.uri);
          if (!meta.hypervisor && localEnv?.HOME && this.#stateDir) {
            await ensureLocalUvmEvidence({
              home: localEnv.HOME,
              stateDir: this.#stateDir,
              domain: meta.domain,
              uuid: meta.uuid,
              instanceID: meta.instanceID,
              installID: meta.installID,
            }).catch(() => {});
          }
          const cleanupRes = await runner("uvm-cleanup", [meta.domain], {
            env: localEnv,
            signal,
          }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
          cleanedViaUvm = cleanupRes.code === 0;
        }
        if (!cleanedViaUvm) {
          const st = await virshDomainState(
            virsh,
            meta.uri,
            meta.domain,
            signal,
          );
          if (st.state !== "stopped") {
            await virshDestroyDomain(virsh, meta.uri, meta.domain, signal);
          }
          // NEVER pass --remove-all-storage: only explicitly tracked overlayPaths are removed below.
          await virshUndefineDomain(virsh, meta.uri, meta.domain, signal);
        }
      }

      for (const filePath of meta.overlayPaths) {
        await this.#removeOverlayFile(
          meta.storageDir,
          filePath,
          meta.hypervisor,
          signal,
        );
      }

      this.#pinnedUuids.delete(
        pinIdentityKey({
          uri: meta.uri,
          domain: meta.domain,
          hypervisorHost: meta.hypervisor?.hypervisorHost,
          hypervisorPort: meta.hypervisor?.hypervisorPort,
          hypervisorSshUser: meta.hypervisor?.hypervisorSshUser,
        }),
      );

      const store = this.#knownHostsStore ??
        (this.#stateDir ? sharedKnownHostsStore(this.#stateDir) : undefined);
      if (store) {
        await store.forget(meta.instanceID).catch(() => {});
      }
    },

    listManaged: async (
      pool: TargetRecord,
      installID: string,
      signal?: AbortSignal,
    ): Promise<readonly TargetManagedInstance[]> => {
      const poolCfg = validateLibvirtPoolConfig(pool.config);
      const hv = extractHypervisorConfig(poolCfg);
      const virsh = this.#virshFor(hv);
      const domains = await virshListDomains(virsh, poolCfg.uri, signal);
      const managed: TargetManagedInstance[] = [];

      for (const domain of domains) {
        const meta = await virshGetOtkMetadata(
          virsh,
          poolCfg.uri,
          domain,
          signal,
        );
        if (!meta || meta.install !== installID) continue;
        const uuidLookup = await virshDomuuid(
          virsh,
          poolCfg.uri,
          domain,
          signal,
        );
        if (!uuidLookup.uuid) continue;

        const blocks = await virshDomblklist(
          virsh,
          poolCfg.uri,
          domain,
          signal,
        );
        const overlayPaths = blocks
          .filter((blk) =>
            blk.device === "disk" &&
            isPathStrictlyInsideDir(poolCfg.storageDir, blk.source)
          )
          .map((blk) => normalize(blk.source).replace(/\/+$/, ""));

        // Deduplicate while preserving order.
        const uniqueOverlays = [...new Set(overlayPaths)];
        const hypervisorFields = hv ? { ...hv } : {};
        managed.push({
          instanceID: meta.instance,
          externalRef: uuidLookup.uuid,
          destroyMeta: {
            provider: this.kind,
            uri: poolCfg.uri,
            uuid: uuidLookup.uuid,
            domain,
            overlayPaths: uniqueOverlays,
            storageDir: poolCfg.storageDir,
            installID: meta.install,
            instanceID: meta.instance,
            cloneStrategy: poolCfg.cloneStrategy,
            ...hypervisorFields,
          },
        });
      }

      return managed;
    },
  };
}

export function createLibvirtLocalProvider(
  ports?: LibvirtProviderPorts,
): LibvirtLocalProvider {
  return new LibvirtLocalProvider(ports);
}
