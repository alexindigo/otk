// SPDX-License-Identifier: LGPL-3.0-only
import {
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
  extractManagementConfig,
  formatOtkDescription,
  formatOtkTags,
  hasOtkInstallTag,
  mergeNestingFeature,
  parseOtkDescription,
  PROXMOX_LXC_DESCRIPTOR,
  type ProxmoxLxcPoolConfig,
  type ProxmoxLxcStaticConfig,
  type ProxmoxManagementConfig,
  publicProxmoxLxcConfig,
  validateCtid,
  validateNodeName,
  validatePoolNetwork,
  validateProxmoxLxcPoolConfig,
  validateProxmoxLxcStaticConfig,
  verifyMergedFeatures,
} from "./config.ts";
import type { ProxmoxContainerConfig, ProxmoxManager } from "./manager.ts";
import { createApiProxmoxManager, type PveHttpClient } from "./pve-api.ts";
import {
  createPctProxmoxManager,
  createSshPctRunner,
  pctExecOverSsh,
  pctPullOverSsh,
  type PctRunner,
  pctSyncOverSsh,
} from "./pve-ssh.ts";
import {
  defaultResolveProxmoxSecret,
  type ProxmoxSecretResolver,
} from "./secret.ts";

export interface ProxmoxLxcProviderPorts {
  readonly pct?: PctRunner;
  readonly ssh?: SshSpawner;
  readonly managementSsh?: SshSpawner;
  readonly guestSsh?: SshSpawner;
  readonly httpClient?: PveHttpClient;
  readonly resolveSecret?: ProxmoxSecretResolver;
  readonly knownHostsStore?: KnownHostsStore;
  readonly stateDir?: string;
  readonly taskPollIntervalMs?: number;
  readonly taskTimeoutMs?: number;
  readonly ipDiscoveryAttempts?: number;
  readonly ipDiscoveryDelayMs?: number;
}

interface ProxmoxDestroyMeta {
  readonly node: string;
  readonly ctid: number;
  readonly instanceID: string;
  readonly installID: string;
  readonly management: ProxmoxManagementConfig;
}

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

function cloneHostnameFor(instanceID: string): string {
  const sanitized = `otk-${instanceID}`
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 63);
  return sanitized || "otk-lxc";
}

function managedCloneInstance(
  config: ProxmoxContainerConfig,
  installID: string,
): string | undefined {
  const instanceID = parseOtkDescription(config.description);
  if (instanceID && hasOtkInstallTag(config.tags, installID)) return instanceID;

  // Proxmox writes the provisional marker during clone allocation, before
  // polling, read-back, or the config update that installs the final markers.
  const pending =
    /^otk-cloning=([A-Za-z0-9._-]{1,128});otk-install=([A-Za-z0-9._-]{1,128});ctid=(\d+)$/
      .exec(config.description ?? "");
  if (
    pending?.[2] === installID &&
    pending[3] === String(config.ctid) &&
    config.raw?.hostname === cloneHostnameFor(pending[1])
  ) {
    return pending[1];
  }
}

function configuredGuestHost(
  target: TargetRecord,
  cfg: ProxmoxLxcStaticConfig,
): string | undefined {
  // The broker reserves f- IDs for pool instances. Older instances stored
  // a DHCP discovery in guestHost; only a static target can configure one.
  return target.id.startsWith("f-") ? undefined : cfg.guestHost;
}

function formatExternalRef(node: string, ctid: number): string {
  return `${node}/${ctid}`;
}

function parseExternalRef(
  externalRef: string,
): { readonly node?: string; readonly ctid: number } {
  const trimmed = externalRef.trim();
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      throw new TargetError(
        "destroy_ownership_mismatch",
        "Refusing to destroy Proxmox LXC: malformed externalRef",
        { status: 409 },
      );
    }
    const node = validateNodeName(parts[0]);
    const ctid = validateCtid(parts[1], "externalRef CTID");
    return { node, ctid };
  }
  return { ctid: validateCtid(trimmed, "externalRef CTID") };
}

function parseDestroyMeta(
  raw: Readonly<Record<string, unknown>>,
): ProxmoxDestroyMeta {
  const nodeRaw = typeof raw.node === "string" ? raw.node.trim() : "";
  if (!nodeRaw) {
    throw new TargetError(
      "invalid_destroy_meta",
      "Missing Proxmox node in destroy metadata",
      { status: 400 },
    );
  }
  const node = validateNodeName(nodeRaw);
  const ctid = validateCtid(raw.ctid, "ctid");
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
  const management = extractManagementConfig(raw);
  return { node, ctid, instanceID, installID, management };
}

/** Proxmox VE LXC static container and safe template-clone pool compute target provider. */
export class ProxmoxLxcProvider implements TargetProvider {
  readonly kind = "proxmox-lxc";
  readonly descriptor = PROXMOX_LXC_DESCRIPTOR;
  readonly #pctOverride?: PctRunner;
  readonly #managementSsh: SshSpawner;
  readonly #guestSsh: SshSpawner;
  readonly #httpClient?: PveHttpClient;
  readonly #resolveSecret: ProxmoxSecretResolver;
  readonly #knownHostsStore?: KnownHostsStore;
  readonly #stateDir?: string;
  readonly #taskPollIntervalMs?: number;
  readonly #taskTimeoutMs?: number;
  readonly #ipDiscoveryAttempts: number;
  readonly #ipDiscoveryDelayMs: number;

  constructor(ports: ProxmoxLxcProviderPorts = {}) {
    this.#pctOverride = ports.pct;
    this.#managementSsh = ports.managementSsh ?? ports.ssh ?? defaultSshSpawner;
    this.#guestSsh = ports.guestSsh ?? ports.ssh ?? defaultSshSpawner;
    this.#httpClient = ports.httpClient;
    this.#resolveSecret = ports.resolveSecret ?? defaultResolveProxmoxSecret;
    this.#knownHostsStore = ports.knownHostsStore;
    this.#stateDir = ports.stateDir;
    this.#taskPollIntervalMs = ports.taskPollIntervalMs;
    this.#taskTimeoutMs = ports.taskTimeoutMs;
    this.#ipDiscoveryAttempts = ports.ipDiscoveryAttempts ??
      DEFAULT_IP_DISCOVERY_ATTEMPTS;
    this.#ipDiscoveryDelayMs = ports.ipDiscoveryDelayMs ??
      DEFAULT_IP_DISCOVERY_DELAY_MS;
  }

  #managerFor(node: string, mgmt: ProxmoxManagementConfig): ProxmoxManager {
    if (mgmt.managementTransport === "ssh") {
      const pct = this.#pctOverride ??
        createSshPctRunner(this.#managementSsh, mgmt, {
          node,
          knownHostsStore: this.#knownHostsStore,
          stateDir: this.#stateDir,
        });
      return createPctProxmoxManager(pct);
    }
    return createApiProxmoxManager(node, mgmt, this.#resolveSecret, {
      httpClient: this.#httpClient,
      taskPollIntervalMs: this.#taskPollIntervalMs,
      taskTimeoutMs: this.#taskTimeoutMs,
    });
  }

  #guestSshConnection(
    target: TargetRecord,
    cfg: ProxmoxLxcStaticConfig,
    host: string,
  ): SshTargetConnection {
    return {
      host,
      sshUser: cfg.guestSshUser!,
      workspace: cfg.workspace,
      platform: "linux",
      ...(cfg.guestPort !== undefined ? { port: cfg.guestPort } : {}),
      ...(cfg.guestSshKeyPath ? { sshKeyPath: cfg.guestSshKeyPath } : {}),
      ...(cfg.guestKnownHosts ? { knownHosts: cfg.guestKnownHosts } : {}),
      ...(this.#stateDir ? { stateDir: this.#stateDir } : {}),
      targetKey: target.id,
    };
  }

  async #resolveGuestHost(
    target: TargetRecord,
    cfg: ProxmoxLxcStaticConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    const configuredHost = configuredGuestHost(target, cfg);
    if (configuredHost) return configuredHost;
    const mgmt = extractManagementConfig(cfg);
    const manager = this.#managerFor(cfg.node, mgmt);
    const ip = await manager.discoverGuestIp(cfg.ctid, signal);
    if (!ip) {
      throw new TargetError(
        "guest_address_unavailable",
        `Could not discover IP address for Proxmox LXC ${cfg.ctid}`,
        { status: 502 },
      );
    }
    return ip;
  }

  validateConfig(
    config: Readonly<Record<string, unknown>>,
    options?: {
      readonly existing?: Readonly<Record<string, unknown>>;
      readonly mode?: TargetMode;
      readonly signal?: AbortSignal;
    },
  ): Promise<Readonly<Record<string, unknown>>> {
    try {
      const mode: TargetMode = options?.mode ??
        (config.templateCtid !== undefined && config.ctid === undefined
          ? "pool"
          : "static");
      if (mode === "pool") {
        return Promise.resolve(
          validateProxmoxLxcPoolConfig(config, options?.existing),
        );
      }
      return Promise.resolve(
        validateProxmoxLxcStaticConfig(config, options?.existing),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicProxmoxLxcConfig(config);
  }

  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    const raw = typeof config.workspace === "string"
      ? config.workspace.trim()
      : "";
    if (!raw) {
      throw new TargetError(
        "invalid_config",
        "workspace must be an absolute disk-backed path inside the container",
        { status: 400 },
      );
    }
    return validateWorkspacePath(raw);
  }

  async status(
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<TargetStatus> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    const mgmt = extractManagementConfig(cfg);
    const manager = this.#managerFor(cfg.node, mgmt);
    const st = await manager.getStatus(cfg.ctid, signal);
    let address: string | undefined;
    if (cfg.guestTransport === "ssh") {
      address = configuredGuestHost(target, cfg);
      if (!address && st.state === "running") {
        address = await manager.discoverGuestIp(cfg.ctid, signal);
      }
    }
    return {
      id: target.id,
      state: st.state,
      workspace: cfg.workspace,
      ...(address ? { address } : {}),
      ...(st.detail ? { detail: st.detail } : {}),
    };
  }

  async start(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    const mgmt = extractManagementConfig(cfg);
    await this.#managerFor(cfg.node, mgmt).startContainer(cfg.ctid, signal);
  }

  async stop(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    const mgmt = extractManagementConfig(cfg);
    await this.#managerFor(cfg.node, mgmt).shutdownContainer(cfg.ctid, signal);
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    if (cfg.guestTransport === "pct-exec") {
      const mgmt = extractManagementConfig(cfg);
      if (mgmt.managementTransport !== "ssh") {
        throw new TargetError(
          "invalid_transport_combination",
          "guestTransport 'pct-exec' requires managementTransport 'ssh'",
          { status: 400 },
        );
      }
      yield* pctExecOverSsh(
        this.#managementSsh,
        mgmt,
        cfg.ctid,
        cfg.workspace,
        input,
        {
          node: cfg.node,
          knownHostsStore: this.#knownHostsStore,
          stateDir: this.#stateDir,
        },
      );
      return;
    }

    const host = await this.#resolveGuestHost(target, cfg, input.signal);
    yield* sshExec(
      this.#guestSsh,
      this.#guestSshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    if (cfg.guestTransport === "pct-exec") {
      const mgmt = extractManagementConfig(cfg);
      if (mgmt.managementTransport !== "ssh") {
        throw new TargetError(
          "invalid_transport_combination",
          "guestTransport 'pct-exec' requires managementTransport 'ssh'",
          { status: 400 },
        );
      }
      return await pctSyncOverSsh(
        this.#managementSsh,
        mgmt,
        cfg.ctid,
        cfg.workspace,
        input,
        {
          node: cfg.node,
          knownHostsStore: this.#knownHostsStore,
          stateDir: this.#stateDir,
        },
      );
    }

    const host = await this.#resolveGuestHost(target, cfg, input.signal);
    return await sshSync(
      this.#guestSsh,
      this.#guestSshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    const cfg = validateProxmoxLxcStaticConfig(target.config);
    if (cfg.guestTransport === "pct-exec") {
      const mgmt = extractManagementConfig(cfg);
      if (mgmt.managementTransport !== "ssh") {
        throw new TargetError(
          "invalid_transport_combination",
          "guestTransport 'pct-exec' requires managementTransport 'ssh'",
          { status: 400 },
        );
      }
      yield* pctPullOverSsh(
        this.#managementSsh,
        mgmt,
        cfg.ctid,
        input,
        {
          node: cfg.node,
          knownHostsStore: this.#knownHostsStore,
          stateDir: this.#stateDir,
        },
      );
      return;
    }

    const host = await this.#resolveGuestHost(target, cfg, input.signal);
    yield* sshPull(
      this.#guestSsh,
      this.#guestSshConnection(target, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  readonly snapshots: NonNullable<TargetProvider["snapshots"]> = {
    list: async (target: TargetRecord, signal?: AbortSignal) => {
      const cfg = validateProxmoxLxcStaticConfig(target.config);
      const mgmt = extractManagementConfig(cfg);
      return await this.#managerFor(cfg.node, mgmt).listSnapshots(
        cfg.ctid,
        signal,
      );
    },
    create: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateProxmoxLxcStaticConfig(target.config);
      const mgmt = extractManagementConfig(cfg);
      return await this.#managerFor(cfg.node, mgmt).createSnapshot(
        cfg.ctid,
        name,
        signal,
      );
    },
    revert: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateProxmoxLxcStaticConfig(target.config);
      const mgmt = extractManagementConfig(cfg);
      await this.#managerFor(cfg.node, mgmt).revertSnapshot(
        cfg.ctid,
        name,
        signal,
      );
    },
    delete: async (
      target: TargetRecord,
      name: string,
      signal?: AbortSignal,
    ) => {
      const cfg = validateProxmoxLxcStaticConfig(target.config);
      const mgmt = extractManagementConfig(cfg);
      await this.#managerFor(cfg.node, mgmt).deleteSnapshot(
        cfg.ctid,
        name,
        signal,
      );
    },
  };

  async #verifyCloneOwnership(
    manager: ProxmoxManager,
    meta: ProxmoxDestroyMeta,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { config, notFound } = await manager.getConfig(meta.ctid, signal);
    if (notFound) return false;
    if (
      config?.ctid !== meta.ctid ||
      managedCloneInstance(config, meta.installID) !== meta.instanceID
    ) {
      throw new TargetError(
        "destroy_ownership_mismatch",
        "Refusing to destroy Proxmox LXC: container ownership markers do not match",
        { status: 409 },
      );
    }
    if (config.raw?.lock === "create") {
      throw new TargetError(
        "proxmox_clone_pending",
        "Proxmox LXC clone is still locked for creation; retry cleanup later",
        { status: 409 },
      );
    }
    return true;
  }

  async #destroyOwnedClone(
    manager: ProxmoxManager,
    meta: ProxmoxDestroyMeta,
    signal?: AbortSignal,
  ): Promise<void> {
    const status = await manager.getStatus(meta.ctid, signal);
    if (
      status.notFound ||
      !await this.#verifyCloneOwnership(manager, meta, signal)
    ) return;
    if (status.state === "error" || status.state === "unknown") {
      throw new TargetError(
        "proxmox_status_failed",
        "Could not confirm Proxmox container status before destruction",
        { status: 502, cause: new Error(status.detail) },
      );
    }
    // Proxmox stop and delete have no conditional ownership parameter.
    // Check immediately before each mutation and never force deletion.
    if (status.state !== "stopped") {
      await manager.stopContainer(meta.ctid, signal);
      if (!await this.#verifyCloneOwnership(manager, meta, signal)) return;
    }
    await manager.destroyContainer(meta.ctid, signal);
  }

  readonly pool: TargetPoolCapability = {
    fork: async (
      pool: TargetRecord,
      input: TargetPoolForkInput,
      signal?: AbortSignal,
    ): Promise<TargetPoolForkResult> => {
      const poolCfg: ProxmoxLxcPoolConfig = validateProxmoxLxcPoolConfig(
        pool.config,
      );
      const mgmt = extractManagementConfig(poolCfg);
      const manager = this.#managerFor(poolCfg.node, mgmt);

      // 1. Inspect template and strictly refuse privileged templates (nesting=1 on privileged CT is an escape vector).
      const templateLookup = await manager.getConfig(
        poolCfg.templateCtid,
        signal,
      );
      if (templateLookup.notFound || !templateLookup.config) {
        throw new TargetError(
          "template_not_found",
          `Proxmox LXC template CT ${poolCfg.templateCtid} does not exist`,
          { status: 404 },
        );
      }
      if (!templateLookup.config.unprivileged) {
        throw new TargetError(
          "privileged_template_rejected",
          `Refusing to clone privileged Proxmox LXC template CT ${poolCfg.templateCtid}; unprivileged: 1 is required`,
          { status: 400 },
        );
      }
      validatePoolNetwork(
        poolCfg,
        templateLookup.config.net0,
        templateLookup.config.raw,
      );

      // 2. Allocate a free CTID in [ctidMin, ctidMax] with collision retry.
      const existingList = await manager.listContainers(signal);
      const occupied = new Set<number>(existingList.map((item) => item.ctid));
      occupied.add(poolCfg.templateCtid);

      const hostname = cloneHostnameFor(input.instanceID);
      const expectedDescription = formatOtkDescription(input.instanceID);
      const expectedTags = formatOtkTags(input.installID);
      const pendingDescription =
        `otk-cloning=${input.instanceID.trim()};otk-install=${input.installID.trim()}`;
      let clonedCtid: number | undefined;

      for (let ctid = poolCfg.ctidMin; ctid <= poolCfg.ctidMax; ctid++) {
        if (occupied.has(ctid)) continue;
        const outcome = await manager.cloneContainer(
          {
            templateCtid: poolCfg.templateCtid,
            newCtid: ctid,
            hostname,
            description: `${pendingDescription};ctid=${ctid}`,
            cloneMode: poolCfg.cloneMode,
            ...(poolCfg.storage ? { storage: poolCfg.storage } : {}),
          },
          signal,
        );
        if (outcome.ok) {
          clonedCtid = ctid;
          break;
        }
        if (outcome.collision) {
          occupied.add(ctid);
          continue;
        }
        throw new TargetError(
          "proxmox_clone_failed",
          `Failed to clone Proxmox LXC template CT ${poolCfg.templateCtid}`,
          { status: 502, cause: new Error(outcome.message) },
        );
      }

      if (clonedCtid === undefined) {
        throw new TargetError(
          "ctid_pool_exhausted",
          `No free CTID available in reserved Proxmox pool range ${poolCfg.ctidMin}-${poolCfg.ctidMax}`,
          { status: 409 },
        );
      }

      const meta: ProxmoxDestroyMeta = {
        node: poolCfg.node,
        ctid: clonedCtid,
        instanceID: input.instanceID.trim(),
        installID: input.installID.trim(),
        management: mgmt,
      };
      try {
        // 3. Read cloned config, merge nesting=1 preserving existing flags, overwrite description & tags.
        const initialLookup = await manager.getConfig(clonedCtid, signal);
        if (initialLookup.notFound || !initialLookup.config) {
          throw new TargetError(
            "clone_verification_failed",
            `Cloned Proxmox LXC ${clonedCtid} configuration could not be read`,
            { status: 502 },
          );
        }
        const initialCfg = initialLookup.config;
        if (
          managedCloneInstance(initialCfg, meta.installID) !== meta.instanceID
        ) {
          throw new TargetError(
            "clone_verification_failed",
            "Cloned Proxmox LXC did not contain the initial ownership marker",
            { status: 502 },
          );
        }
        if (!initialCfg.unprivileged) {
          throw new TargetError(
            "privileged_template_rejected",
            `Cloned Proxmox LXC ${clonedCtid} is not unprivileged; aborting`,
            { status: 400 },
          );
        }

        const mergedFeatures = mergeNestingFeature(initialCfg.features);
        const mergedNet0 = validatePoolNetwork(
          poolCfg,
          initialCfg.net0,
          initialCfg.raw,
        );

        await manager.updateConfig(
          clonedCtid,
          {
            features: mergedFeatures,
            description: expectedDescription,
            tags: expectedTags,
            ...(mergedNet0 ? { net0: mergedNet0 } : {}),
          },
          signal,
        );

        // 4. Read-back verification of unprivileged, merged features, description, and tags.
        const verifyLookup = await manager.getConfig(clonedCtid, signal);
        if (verifyLookup.notFound || !verifyLookup.config) {
          throw new TargetError(
            "clone_verification_failed",
            `Failed to verify Proxmox LXC ${clonedCtid} after configuration update`,
            { status: 502 },
          );
        }
        const readBack = verifyLookup.config;
        if (
          !readBack.unprivileged ||
          !verifyMergedFeatures(initialCfg.features, readBack.features) ||
          parseOtkDescription(readBack.description) !== meta.instanceID ||
          !hasOtkInstallTag(readBack.tags, meta.installID)
        ) {
          throw new TargetError(
            "clone_verification_failed",
            `Proxmox LXC ${clonedCtid} failed post-clone safety read-back verification`,
            { status: 502 },
          );
        }

        // 5. Start container.
        await manager.startContainer(clonedCtid, signal);

        // 6. Discover guest IP ONLY when guestTransport === "ssh" (pct-exec needs no guest IP wait!).
        if (poolCfg.guestTransport === "ssh") {
          const attempts = Math.max(1, this.#ipDiscoveryAttempts);
          for (let attempt = 0; attempt < attempts; attempt++) {
            if (await manager.discoverGuestIp(clonedCtid, signal)) break;
            if (attempt + 1 < attempts) {
              await sleepWithAbort(this.#ipDiscoveryDelayMs, signal);
            }
          }
        }

        const forkConfig: ProxmoxLxcStaticConfig = {
          node: poolCfg.node,
          ctid: clonedCtid,
          ...mgmt,
          guestTransport: poolCfg.guestTransport,
          workspace: poolCfg.workspace,
          ...(poolCfg.guestTransport === "ssh"
            ? {
              ...(poolCfg.guestPort !== undefined
                ? { guestPort: poolCfg.guestPort }
                : {}),
              guestSshUser: poolCfg.guestSshUser!,
              guestSshKeyPath: poolCfg.guestSshKeyPath!,
            }
            : {}),
        };

        const destroyMeta: Record<string, unknown> = {
          provider: this.kind,
          node: poolCfg.node,
          ctid: clonedCtid,
          instanceID: meta.instanceID,
          installID: meta.installID,
          ...mgmt,
        };

        return {
          externalRef: formatExternalRef(poolCfg.node, clonedCtid),
          config: forkConfig,
          destroyMeta,
        };
      } catch (error) {
        try {
          await this.#destroyOwnedClone(manager, meta);
        } catch (rollbackError) {
          const cause = new AggregateError(
            [error, rollbackError],
            `Proxmox LXC rollback failed for ${meta.node}/${meta.ctid} (${meta.instanceID})`,
          );
          if (error instanceof TargetError) {
            throw new TargetError(error.code, error.safeMessage, {
              status: error.status,
              cause,
            });
          }
          if (error instanceof Error && error.name === "AbortError") {
            throw Object.assign(new DOMException(error.message, error.name), {
              cause,
            });
          }
          throw new Error(
            error instanceof Error ? error.message : String(error),
            { cause },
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
      const meta = parseDestroyMeta(destroyMeta);

      // Verification 1: externalRef must match destroyMeta.ctid (and node if present).
      if (externalRef) {
        const parsedRef = parseExternalRef(externalRef);
        if (
          parsedRef.ctid !== meta.ctid ||
          (parsedRef.node !== undefined && parsedRef.node !== meta.node)
        ) {
          throw new TargetError(
            "destroy_ownership_mismatch",
            "Refusing to destroy Proxmox LXC: externalRef does not match destroyMeta CTID/node",
            { status: 409 },
          );
        }
      }

      const manager = this.#managerFor(meta.node, meta.management);
      await this.#destroyOwnedClone(manager, meta, signal);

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
      const poolCfg = validateProxmoxLxcPoolConfig(pool.config);
      const mgmt = extractManagementConfig(poolCfg);
      const manager = this.#managerFor(poolCfg.node, mgmt);
      const containers = await manager.listContainers(signal);
      const managed: TargetManagedInstance[] = [];

      for (const ct of containers) {
        if (
          ct.ctid < poolCfg.ctidMin ||
          ct.ctid > poolCfg.ctidMax ||
          ct.ctid === poolCfg.templateCtid
        ) {
          continue;
        }
        const lookup = await manager.getConfig(ct.ctid, signal);
        if (lookup.notFound || !lookup.config) continue;
        const instanceID = managedCloneInstance(lookup.config, installID);
        if (!instanceID) continue;

        managed.push({
          instanceID,
          externalRef: formatExternalRef(poolCfg.node, ct.ctid),
          destroyMeta: {
            provider: this.kind,
            node: poolCfg.node,
            ctid: ct.ctid,
            instanceID,
            installID,
            ...mgmt,
          },
        });
      }

      return managed;
    },
  };
}

export function createProxmoxLxcProvider(
  ports?: ProxmoxLxcProviderPorts,
): ProxmoxLxcProvider {
  return new ProxmoxLxcProvider(ports);
}
