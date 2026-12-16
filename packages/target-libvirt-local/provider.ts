// SPDX-License-Identifier: LGPL-3.0-only
import type {
  TargetExecEvent,
  TargetExecInput,
  TargetProvider,
  TargetPullEvent,
  TargetPullInput,
  TargetRecord,
  TargetStatus,
  TargetSyncInput,
  TargetSyncResult,
} from "@otk/target-contract";
import {
  LIBVIRT_LOCAL_DESCRIPTOR,
  type LibvirtTargetConfig,
  publicLibvirtTargetConfig,
  validateLibvirtTargetConfig,
} from "./config.ts";
import {
  defaultSshSpawner,
  type KnownHostsStore,
  sshExec,
  sshPull,
  type SshSpawner,
  sshSync,
  type SshTargetConnection,
} from "@otk/target-ssh-core";
import {
  defaultVirshRunner,
  virshCreateSnapshot,
  virshDeleteSnapshot,
  virshDiscoverAddress,
  virshDomainState,
  virshListSnapshots,
  virshRevertSnapshot,
  type VirshRunner,
  virshStartDomain,
  virshStopDomain,
} from "./virsh.ts";

export interface LibvirtProviderPorts {
  readonly virsh?: VirshRunner;
  readonly ssh?: SshSpawner;
  readonly knownHostsStore?: KnownHostsStore;
  readonly stateDir?: string;
}

/** Local libvirt (`qemu:///session` and `qemu:///system`) compute target provider. */
export class LibvirtLocalProvider implements TargetProvider {
  readonly kind = "libvirt-local";
  readonly descriptor = LIBVIRT_LOCAL_DESCRIPTOR;
  readonly #virsh: VirshRunner;
  readonly #ssh: SshSpawner;
  readonly #knownHostsStore?: KnownHostsStore;
  readonly #stateDir?: string;

  constructor(ports: LibvirtProviderPorts = {}) {
    this.#virsh = ports.virsh ?? defaultVirshRunner;
    this.#ssh = ports.ssh ?? defaultSshSpawner;
    this.#knownHostsStore = ports.knownHostsStore;
    this.#stateDir = ports.stateDir;
  }

  validateConfig(
    config: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>> {
    return Promise.resolve(validateLibvirtTargetConfig(config));
  }

  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicLibvirtTargetConfig(config);
  }

  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    return validateLibvirtTargetConfig(config).workspace;
  }

  async #resolveHost(
    cfg: LibvirtTargetConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    if (cfg.host) return cfg.host;
    const ip = await virshDiscoverAddress(
      this.#virsh,
      cfg.uri,
      cfg.domain,
      signal,
    );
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
    const { state, detail } = await virshDomainState(
      this.#virsh,
      cfg.uri,
      cfg.domain,
      signal,
    );
    let address = cfg.host;
    if (!address && state === "running") {
      address = await virshDiscoverAddress(
        this.#virsh,
        cfg.uri,
        cfg.domain,
        signal,
      );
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
    await virshStartDomain(this.#virsh, cfg.uri, cfg.domain, signal);
  }

  async stop(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateLibvirtTargetConfig(target.config);
    await virshStopDomain(this.#virsh, cfg.uri, cfg.domain, signal);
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
    const host = await this.#resolveHost(cfg, input.signal);
    yield* sshPull(
      this.#ssh,
      this.#sshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  readonly snapshots: NonNullable<TargetProvider["snapshots"]> = {
    list: (target: TargetRecord, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      return virshListSnapshots(this.#virsh, cfg.uri, cfg.domain, signal);
    },
    create: (target: TargetRecord, name: string, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      return virshCreateSnapshot(
        this.#virsh,
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
    revert: (target: TargetRecord, name: string, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      return virshRevertSnapshot(
        this.#virsh,
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
    delete: (target: TargetRecord, name: string, signal?: AbortSignal) => {
      const cfg = validateLibvirtTargetConfig(target.config);
      return virshDeleteSnapshot(
        this.#virsh,
        cfg.uri,
        cfg.domain,
        name,
        signal,
      );
    },
  };
}

export function createLibvirtLocalProvider(
  ports?: LibvirtProviderPorts,
): LibvirtLocalProvider {
  return new LibvirtLocalProvider(ports);
}
