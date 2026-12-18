// SPDX-License-Identifier: LGPL-3.0-only
import { join, normalize } from "@std/path";
import {
  TargetError,
  type TargetExecEvent,
  type TargetExecInput,
  TargetForkCleanupError,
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
  virshGetOtkMetadata,
  virshHasDomainUuid,
  virshListDomains,
  virshListSnapshots,
  virshRevertSnapshot,
  type VirshRunner,
  virshSetOtkMetadata,
  virshStartDomain,
  virshStopDomain,
  virshUndefineDomain,
} from "./virsh.ts";

export interface LibvirtProviderPorts {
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
  readonly hypervisor?: LibvirtHypervisorConfig;
  readonly failedClone?: "virt-clone" | "uvm-fork";
  readonly needsDiskInventory?: boolean;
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

function cloneInstanceDir(storageDir: string, instanceID: string): string {
  return assertPathStrictlyInsideDir(storageDir, join(storageDir, instanceID));
}

function instanceOverlays(
  storageDir: string,
  instanceID: string,
  paths: readonly string[],
): string[] {
  const instanceDir = cloneInstanceDir(storageDir, instanceID);
  return [
    ...new Set(
      paths.filter((path) => isPathStrictlyInsideDir(instanceDir, path))
        .map((path) => normalize(path).replace(/\/+$/, "")),
    ),
  ];
}

function isPoolFork(target: TargetRecord, cfg: LibvirtTargetConfig): boolean {
  // Older fork records persisted the DHCP address as a host override. They
  // are synthetic static targets, with a reserved ID and derived domain name.
  return target.id.startsWith("f-") && cfg.domain === `otk-${target.id}`;
}

function explicitHost(
  target: TargetRecord,
  cfg: LibvirtTargetConfig,
): string | undefined {
  return isPoolFork(target, cfg) ? undefined : cfg.host;
}

function parseUvmForkOutput(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const paths: string[] = [];
    for (const key of ["overlayPaths", "overlays", "disks"] as const) {
      const val = parsed[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === "string" && item) {
            paths.push(item);
          }
        }
      }
    }
    return paths;
  } catch {
    return [];
  }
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
  const failedClone = raw.failedClone === "virt-clone" ||
      raw.failedClone === "uvm-fork"
    ? raw.failedClone
    : undefined;
  if (failedClone && domain !== cloneDomainNameFor(instanceID)) {
    throw new TargetError(
      "invalid_destroy_meta",
      "Failed-clone UUID must belong to the recorded instance",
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
  const hypervisor = extractHypervisorConfig(raw);
  return {
    uri: uriRaw,
    uuid,
    domain,
    overlayPaths: instanceOverlays(storageDir, instanceID, overlayPaths),
    storageDir,
    installID,
    instanceID,
    ...(failedClone ? { failedClone } : {}),
    ...(failedClone === "uvm-fork" && raw.needsDiskInventory === true
      ? { needsDiskInventory: true }
      : {}),
    ...(hypervisor ? { hypervisor } : {}),
  };
}

/** Local and LAN libvirt (`qemu:///session` and `qemu:///system`) compute target and pool provider. */
export class LibvirtLocalProvider implements TargetProvider {
  readonly kind = "libvirt-local";
  readonly descriptor = LIBVIRT_LOCAL_DESCRIPTOR;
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

  async #runtimeDomain(
    cfg: LibvirtTargetConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const hv = extractHypervisorConfig(cfg);
    const runner = this.#virshFor(hv);
    const key = pinIdentityKey(cfg);
    const expected = cfg.domainUuid ?? this.#pinnedUuids.get(key);
    let uuid: string | undefined;
    try {
      const lookup = await virshDomuuid(runner, cfg.uri, cfg.domain, signal);
      signal?.throwIfAborted();
      uuid = lookup.uuid;
      if (!uuid && expected) {
        throw new Error(lookup.error ?? "missing domain UUID");
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (!expected) return cfg.domain;
      throw new TargetError(
        "uuid_lookup_failed",
        "Could not verify pinned libvirt domain UUID",
        { status: 503, cause: error },
      );
    }
    if (uuid) {
      if (expected && uuid !== expected) {
        throw new TargetError(
          "uuid_mismatch",
          "Target domain UUID does not match pinned domain identity",
          {
            status: 409,
            cause: new Error(
              `Expected UUID ${expected} for domain "${cfg.domain}", got ${uuid}`,
            ),
          },
        );
      }
      if (!expected) {
        this.#pinnedUuids.set(key, uuid);
      }
    }
    return uuid ?? cfg.domain;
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
      options?.signal?.throwIfAborted();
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
      options?.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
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
    target: TargetRecord,
    cfg: LibvirtTargetConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    const domain = await this.#runtimeDomain(cfg, signal);
    const host = explicitHost(target, cfg);
    if (host) return host;
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    const ip = await virshDiscoverAddress(runner, cfg.uri, domain, signal);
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
    const domain = await this.#runtimeDomain(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    const { state, detail } = await virshDomainState(
      runner,
      cfg.uri,
      domain,
      signal,
    );
    let address = explicitHost(target, cfg);
    if (!address && state === "running") {
      address = await virshDiscoverAddress(runner, cfg.uri, domain, signal);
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
    const domain = await this.#runtimeDomain(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    await virshStartDomain(runner, cfg.uri, domain, signal);
  }

  async stop(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateLibvirtTargetConfig(target.config);
    const domain = await this.#runtimeDomain(cfg, signal);
    const runner = this.#virshFor(extractHypervisorConfig(cfg));
    await virshStopDomain(runner, cfg.uri, domain, signal);
  }

  async #sshConnection(
    target: TargetRecord,
    cfg: LibvirtTargetConfig,
    host: string,
  ): Promise<SshTargetConnection> {
    const store = this.#knownHostsStore ??
      (this.#stateDir ? sharedKnownHostsStore(this.#stateDir) : undefined);
    let hostKeyAlias: string | undefined;
    if (isPoolFork(target, cfg) && !cfg.knownHosts) {
      const pinnedName = await store?.pinnedHostAlias(target.id);
      if (pinnedName) {
        hostKeyAlias = pinnedName;
      } else if (cfg.host) {
        hostKeyAlias = cfg.port ? `[${cfg.host}]:${cfg.port}` : cfg.host;
      } else if (pinnedName === undefined) {
        hostKeyAlias = `otk-libvirt-${cfg.domainUuid ?? cfg.domain}`;
      }
    }
    return {
      host,
      sshUser: cfg.sshUser,
      workspace: cfg.workspace,
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.sshKeyPath ? { sshKeyPath: cfg.sshKeyPath } : {}),
      ...(cfg.knownHosts ? { knownHosts: cfg.knownHosts } : {}),
      ...(hostKeyAlias ? { hostKeyAlias } : {}),
      ...(this.#stateDir ? { stateDir: this.#stateDir } : {}),
      targetKey: target.id,
    };
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    const cfg = validateLibvirtTargetConfig(target.config);
    const host = await this.#resolveHost(target, cfg, input.signal);
    yield* sshExec(
      this.#ssh,
      await this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    const cfg = validateLibvirtTargetConfig(target.config);
    const host = await this.#resolveHost(target, cfg, input.signal);
    return await sshSync(
      this.#ssh,
      await this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    const cfg = validateLibvirtTargetConfig(target.config);
    const host = await this.#resolveHost(target, cfg, input.signal);
    yield* sshPull(
      this.#ssh,
      await this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  readonly snapshots: NonNullable<TargetProvider["snapshots"]> = {
    list: async (target: TargetRecord, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      const domain = await this.#runtimeDomain(cfg, signal);
      return await virshListSnapshots(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        domain,
        signal,
      );
    },
    create: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      const domain = await this.#runtimeDomain(cfg, signal);
      return await virshCreateSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        domain,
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
      const domain = await this.#runtimeDomain(cfg, signal);
      await virshRevertSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        domain,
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
      const domain = await this.#runtimeDomain(cfg, signal);
      await virshDeleteSnapshot(
        this.#virshFor(extractHypervisorConfig(cfg)),
        cfg.uri,
        domain,
        name,
        signal,
      );
    },
  };

  async #planVirtClone(
    poolCfg: LibvirtPoolConfig,
    input: TargetPoolForkInput,
    domain: string,
    signal?: AbortSignal,
  ): Promise<LibvirtDestroyMeta> {
    const hypervisor = extractHypervisorConfig(poolCfg);
    const baseBlocks = await virshDomblklist(
      this.#virshFor(hypervisor),
      poolCfg.uri,
      poolCfg.baseDomain,
      signal,
    );
    const instanceDir = cloneInstanceDir(poolCfg.storageDir, input.instanceID);
    const diskBlocks = baseBlocks.filter((blk) =>
      blk.device === "disk" && blk.type === "file"
    );
    const overlayPaths = diskBlocks.map(({ target }, index) =>
      join(
        instanceDir,
        `${
          SAFE_DISK_TARGET_PATTERN.test(target) ? target : `disk${index}`
        }.qcow2`,
      )
    );
    // virt-clone requires --file even when the base has no file-backed disk.
    if (overlayPaths.length === 0) {
      overlayPaths.push(join(instanceDir, "disk0.qcow2"));
    }
    return {
      uri: poolCfg.uri,
      uuid: crypto.randomUUID(),
      domain,
      storageDir: poolCfg.storageDir,
      instanceID: input.instanceID,
      installID: input.installID,
      overlayPaths,
      hypervisor,
      failedClone: "virt-clone",
    };
  }

  async #checkedCommand(
    hypervisor: LibvirtHypervisorConfig | undefined,
    program: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.#commandRunnerFor(hypervisor)(
      program,
      args,
      { signal },
    );
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim() || `${program} exited ${result.code}`,
      );
    }
    return result.stdout;
  }

  async #reserveVirtClone(meta: LibvirtDestroyMeta, signal?: AbortSignal) {
    const instanceDir = cloneInstanceDir(meta.storageDir, meta.instanceID);
    // A fresh directory gives the attempt exclusive ownership of the paths.
    await this.#checkedCommand(meta.hypervisor, "/bin/sh", [
      "-c",
      'mkdir -p -- "$1" && mkdir -m 700 -- "$2" && mkdir -- "$2/.otk-clone-ready"',
      "--",
      meta.storageDir,
      instanceDir,
    ], signal);
  }

  async #runVirtClone(
    meta: LibvirtDestroyMeta,
    baseDomain: string,
    signal?: AbortSignal,
  ) {
    const instanceDir = cloneInstanceDir(meta.storageDir, meta.instanceID);
    // Hold the directory lock until virt-clone exits. In particular, an SSH
    // disconnect cannot race cleanup with a clone still copying the disks.
    await this.#checkedCommand(meta.hypervisor, "flock", [
      "-n",
      "--",
      instanceDir,
      "/bin/sh",
      "-c",
      'rmdir -- "$1/.otk-clone-ready" && shift && exec "$@"',
      "--",
      instanceDir,
      "virt-clone",
      "--connect",
      meta.uri,
      "--original",
      baseDomain,
      "--name",
      meta.domain,
      "--uuid",
      meta.uuid,
      ...meta.overlayPaths.flatMap((file) => ["--file", file]),
    ], signal);
  }

  async #closeVirtCloneAdmission(
    meta: LibvirtDestroyMeta,
    signal?: AbortSignal,
  ) {
    const instanceDir = cloneInstanceDir(meta.storageDir, meta.instanceID);
    // If the remote clone hasn't acquired the lock yet, close its start gate.
    // If it holds the lock, leave the receipt for retry after it exits.
    await this.#checkedCommand(meta.hypervisor, "/bin/sh", [
      "-c",
      '[ ! -e "$1" ] || exec flock -n -- "$1" /bin/sh -c ' +
      '\'[ ! -e "$1/.otk-clone-ready" ] || rmdir -- "$1/.otk-clone-ready"\' -- "$1"',
      "--",
      instanceDir,
    ], signal);
  }

  async #ownedDiskInventory(
    meta: LibvirtDestroyMeta,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const blocks = await virshDomblklist(
      this.#virshFor(meta.hypervisor),
      meta.uri,
      meta.uuid,
      signal,
    );
    return instanceOverlays(meta.storageDir, meta.instanceID, [
      ...meta.overlayPaths,
      ...blocks.filter((blk) => blk.device === "disk").map((blk) => blk.source),
    ]);
  }

  async #removeForkArtifacts(meta: LibvirtDestroyMeta, signal?: AbortSignal) {
    const virsh = this.#virshFor(meta.hypervisor);
    const { uri, uuid } = meta;
    if (meta.failedClone === "virt-clone") {
      await this.#closeVirtCloneAdmission(meta, signal);
    }
    let defined = await virshHasDomainUuid(virsh, uri, uuid, signal);
    if (defined && !meta.failedClone) {
      const liveMeta = await virshGetOtkMetadata(virsh, uri, uuid, signal);
      if (
        liveMeta?.instance !== meta.instanceID ||
        liveMeta.install !== meta.installID
      ) {
        defined = await virshHasDomainUuid(virsh, uri, uuid, signal);
        if (defined) {
          throw new TargetError(
            "ownership_mismatch",
            "Refusing to destroy libvirt domain without matching OTK ownership metadata",
            { status: 409 },
          );
        }
      }
    }
    if (defined) {
      let removalError: unknown;
      try {
        // A paused domain is still active. Destroy also handles a shut-off domain.
        await virshDestroyDomain(virsh, uri, uuid, signal);
        await virshUndefineDomain(virsh, uri, uuid, signal);
      } catch (error) {
        signal?.throwIfAborted();
        removalError = error;
      }
      if (await virshHasDomainUuid(virsh, uri, uuid, signal)) {
        throw new Error(`Could not confirm removal of libvirt domain ${uuid}`, {
          cause: removalError,
        });
      }
    }
    for (const file of meta.overlayPaths) {
      await this.#removeOverlayFile(
        meta.storageDir,
        file,
        meta.hypervisor,
        signal,
      );
    }
    if (meta.failedClone === "virt-clone") {
      await this.#checkedCommand(meta.hypervisor, "/bin/sh", [
        "-c",
        '[ ! -e "$1" ] || rmdir -- "$1"',
        "--",
        cloneInstanceDir(meta.storageDir, meta.instanceID),
      ], signal);
    }
  }

  #destroyRecord(meta: LibvirtDestroyMeta): Record<string, unknown> {
    const { hypervisor, ...fields } = meta;
    return { provider: this.kind, ...fields, ...hypervisor };
  }

  readonly pool: TargetPoolCapability = {
    fork: async (
      pool: TargetRecord,
      input: TargetPoolForkInput,
      signal?: AbortSignal,
    ): Promise<TargetPoolForkResult> => {
      const poolCfg = validateLibvirtPoolConfig(pool.config);
      const hv = extractHypervisorConfig(poolCfg);
      const virsh = this.#virshFor(hv);
      const cloneDomain = cloneDomainNameFor(input.instanceID);
      let attempt: LibvirtDestroyMeta | undefined;
      let marked = false;

      try {
        if (poolCfg.cloneStrategy === "virt-clone") {
          const plan = await this.#planVirtClone(
            poolCfg,
            input,
            cloneDomain,
            signal,
          );
          await this.#reserveVirtClone(plan, signal);
          attempt = plan;
          await this.#runVirtClone(plan, poolCfg.baseDomain, signal);
        } else {
          const instanceDir = cloneInstanceDir(
            poolCfg.storageDir,
            input.instanceID,
          );
          const output = await this.#checkedCommand(hv, "uvm-fork", [
            poolCfg.baseDomain,
            cloneDomain,
            "--storage-dir",
            instanceDir,
          ], signal);
          const lookup = await virshDomuuid(
            virsh,
            poolCfg.uri,
            cloneDomain,
            signal,
          );
          if (!lookup.uuid) {
            throw new Error(lookup.error ?? `Missing UUID for ${cloneDomain}`);
          }
          attempt = {
            uri: poolCfg.uri,
            uuid: lookup.uuid,
            domain: cloneDomain,
            storageDir: poolCfg.storageDir,
            instanceID: input.instanceID,
            installID: input.installID,
            overlayPaths: instanceOverlays(
              poolCfg.storageDir,
              input.instanceID,
              parseUvmForkOutput(output),
            ),
            hypervisor: hv,
            failedClone: "uvm-fork",
            needsDiskInventory: true,
          };
        }

        const uuid = attempt.uuid;
        await virshSetOtkMetadata(
          virsh,
          poolCfg.uri,
          uuid,
          input.instanceID,
          input.installID,
          signal,
        );
        marked = true;

        if (attempt.needsDiskInventory) {
          attempt = {
            ...attempt,
            overlayPaths: await this.#ownedDiskInventory(attempt, signal),
            needsDiskInventory: false,
          };
        }

        await virshStartDomain(virsh, poolCfg.uri, uuid, signal);

        const attempts = Math.max(1, this.#ipDiscoveryAttempts);
        for (let attempt = 0; attempt < attempts; attempt++) {
          if (await virshDiscoverAddress(virsh, poolCfg.uri, uuid, signal)) {
            break;
          }
          if (attempt + 1 < attempts) {
            await sleepWithAbort(this.#ipDiscoveryDelayMs, signal);
          }
        }

        const hypervisorFields = hv ? { ...hv } : {};
        const forkConfig: LibvirtTargetConfig = {
          uri: poolCfg.uri,
          domain: cloneDomain,
          domainUuid: uuid,
          sshUser: poolCfg.sshUser,
          workspace: poolCfg.workspace,
          ...(poolCfg.port !== undefined ? { port: poolCfg.port } : {}),
          ...(poolCfg.sshKeyPath ? { sshKeyPath: poolCfg.sshKeyPath } : {}),
          ...hypervisorFields,
        };
        this.#pinnedUuids.set(pinIdentityKey(forkConfig), uuid);

        return {
          externalRef: uuid,
          config: forkConfig,
          destroyMeta: this.#destroyRecord({
            ...attempt,
            failedClone: undefined,
            needsDiskInventory: undefined,
          }),
        };
      } catch (error) {
        if (!attempt) throw error;
        // Once marked, an incomplete uvm inventory can be recovered by
        // listManaged. Leave the domain intact until that inventory succeeds.
        if (attempt.needsDiskInventory && marked) throw error;
        try {
          if (attempt.needsDiskInventory) {
            attempt = {
              ...attempt,
              overlayPaths: await this.#ownedDiskInventory(attempt),
              needsDiskInventory: false,
            };
          }
          await this.#removeForkArtifacts(attempt);
        } catch (cleanupError) {
          throw new TargetForkCleanupError(
            {
              externalRef: attempt.uuid,
              destroyMeta: this.#destroyRecord(attempt),
            },
            "Libvirt fork failed and cleanup must be retried",
            { cause: new AggregateError([error, cleanupError]) },
          );
        }
        throw error;
      }
    },

    destroy: async (
      destroyMeta: Readonly<Record<string, unknown>>,
      externalRef: string,
      signal?: AbortSignal,
    ): Promise<void> => {
      let meta = parseDestroyMeta(destroyMeta);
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

      if (!meta.failedClone) {
        const uuidLookup = await virshDomuuid(
          this.#virshFor(meta.hypervisor),
          meta.uri,
          meta.domain,
          signal,
        );
        if (!uuidLookup.uuid && !uuidLookup.notFound) {
          throw new TargetError(
            "uuid_lookup_failed",
            "Could not verify libvirt domain UUID before destroy",
            {
              status: 500,
              cause: new Error(uuidLookup.error ?? "missing domain UUID"),
            },
          );
        }
        if (uuidLookup.uuid && uuidLookup.uuid !== meta.uuid) {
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
      }
      if (meta.needsDiskInventory) {
        meta = {
          ...meta,
          overlayPaths: await this.#ownedDiskInventory(meta, signal),
          needsDiskInventory: false,
        };
        try {
          await this.#removeForkArtifacts(meta, signal);
        } catch (error) {
          // A retry after undefine needs the inventory even though the domain
          // can no longer answer domblklist.
          throw new TargetForkCleanupError(
            { externalRef: meta.uuid, destroyMeta: this.#destroyRecord(meta) },
            "Libvirt cleanup could not finish",
            { cause: error },
          );
        }
      } else {
        await this.#removeForkArtifacts(meta, signal);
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
        const uuidLookup = await virshDomuuid(
          virsh,
          poolCfg.uri,
          domain,
          signal,
        );
        if (!uuidLookup.uuid) continue;
        const meta = await virshGetOtkMetadata(
          virsh,
          poolCfg.uri,
          uuidLookup.uuid,
          signal,
        );
        if (!meta || meta.install !== installID) continue;

        const receipt: LibvirtDestroyMeta = {
          uri: poolCfg.uri,
          uuid: uuidLookup.uuid,
          domain,
          storageDir: poolCfg.storageDir,
          installID: meta.install,
          instanceID: meta.instance,
          hypervisor: hv,
          overlayPaths: [],
        };
        const overlayPaths = await this.#ownedDiskInventory(receipt, signal);
        managed.push({
          instanceID: meta.instance,
          externalRef: uuidLookup.uuid,
          destroyMeta: this.#destroyRecord({ ...receipt, overlayPaths }),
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
