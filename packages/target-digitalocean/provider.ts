// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64 } from "@std/encoding/base64";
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
  DIGITALOCEAN_DESCRIPTOR,
  type DigitalOceanStaticConfig,
  formatDoForkTags,
  formatDoInstallTag,
  formatDropletName,
  hasDoInstallTag,
  parseDoImagePayload,
  parseDoInstanceTag,
  parseDoSshKeyIds,
  publicDigitalOceanConfig,
  resolveDigitalOceanForkConfig,
  validateDigitalOceanPoolConfig,
  validateDigitalOceanStaticConfig,
  validateDropletId,
} from "./config.ts";
import {
  defaultSleep,
  DigitalOceanApiClient,
  type DigitalOceanFetch,
  type DigitalOceanSleep,
  mapDigitalOceanState,
  selectDropletIpv4,
} from "./do-api.ts";
import {
  buildCloudInitUserData,
  type EphemeralHostKeyPair,
  formatKnownHostsLine,
  generateEphemeralEd25519HostKey,
} from "./host-key.ts";
import {
  defaultResolveDigitalOceanSecret,
  type DigitalOceanSecretResolver,
  parseDigitalOceanSecretRef,
} from "./secret.ts";

export const DEFAULT_DO_READY_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_DO_READY_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_DO_DESTROY_POLL_INTERVAL_MS = 500;
export const DEFAULT_DO_DESTROY_POLL_MAX_INTERVAL_MS = 5_000;
export const DEFAULT_DO_DESTROY_TIMEOUT_MS = 60_000;

export const CLOUD_INIT_EXIT_PENDING = 41;
export const CLOUD_INIT_EXIT_ERROR = 42;

const HOST_KEY_MISMATCH_PATTERN =
  /host key verification failed|remote host identification has changed/i;
const textDecoder = new TextDecoder();

/** Portable POSIX readiness check: waits for cloud-init completion + writable disk-backed workspace & tmp. */
export const DO_READINESS_PROBE_SCRIPT: string = [
  "if command -v cloud-init >/dev/null 2>&1; then",
  '  ci="$(cloud-init status 2>/dev/null || true)"',
  '  case "$ci" in',
  `    *error*) exit ${CLOUD_INIT_EXIT_ERROR} ;;`,
  "    *done*|*disabled*) ;;",
  `    *) exit ${CLOUD_INIT_EXIT_PENDING} ;;`,
  "  esac",
  "elif [ -d /var/lib/cloud ] && [ ! -f /var/lib/cloud/instance/boot-finished ]; then",
  `  exit ${CLOUD_INIT_EXIT_PENDING}`,
  "fi",
  '[ -d "$1" ] && [ -w "$1" ] && [ -d "$1/tmp" ] && [ -w "$1/tmp" ]',
].join("\n");

export interface DigitalOceanProviderPorts {
  readonly ssh?: SshSpawner;
  readonly fetchFn?: DigitalOceanFetch;
  readonly apiBaseUrl?: string;
  readonly resolveSecret?: DigitalOceanSecretResolver;
  readonly knownHostsStore?: KnownHostsStore;
  readonly stateDir?: string;
  readonly clock?: () => number;
  readonly sleep?: DigitalOceanSleep;
  readonly generateHostKey?: (
    comment?: string,
  ) => Promise<EphemeralHostKeyPair>;
  readonly maxApiRetries?: number;
  readonly apiRetryBaseDelayMs?: number;
  readonly apiRetryMaxDelayMs?: number;
  readonly readyPollIntervalMs?: number;
  readonly readyTimeoutMs?: number;
  readonly destroyPollIntervalMs?: number;
  readonly destroyPollMaxIntervalMs?: number;
  readonly destroyTimeoutMs?: number;
}

interface DigitalOceanDestroyMeta {
  readonly dropletId: number;
  readonly apiTokenRef: string;
  readonly instanceID?: string;
  readonly installID?: string;
  readonly region?: string;
}

function parseDestroyMeta(
  raw: Readonly<Record<string, unknown>>,
): DigitalOceanDestroyMeta {
  const dropletId = validateDropletId(raw.dropletId, "destroyMeta.dropletId");
  const apiTokenRef = typeof raw.apiTokenRef === "string"
    ? raw.apiTokenRef.trim()
    : "";
  if (!apiTokenRef) {
    throw new TargetError(
      "invalid_destroy_meta",
      "Missing DigitalOcean apiTokenRef in destroy metadata",
      { status: 400 },
    );
  }
  parseDigitalOceanSecretRef(apiTokenRef);
  const instanceID = typeof raw.instanceID === "string" && raw.instanceID.trim()
    ? raw.instanceID.trim()
    : undefined;
  const installID = typeof raw.installID === "string" && raw.installID.trim()
    ? raw.installID.trim()
    : undefined;
  const region = typeof raw.region === "string" && raw.region.trim()
    ? raw.region.trim()
    : undefined;
  return { dropletId, apiTokenRef, instanceID, installID, region };
}

/** DigitalOcean static droplet and ephemeral droplet-pool compute target provider. */
export class DigitalOceanProvider implements TargetProvider {
  readonly kind = "digitalocean";
  readonly descriptor = DIGITALOCEAN_DESCRIPTOR;
  // Snapshots are intentionally NOT implemented for DigitalOcean (prevents lingering paid snapshots).

  readonly #ssh: SshSpawner;
  readonly #api: DigitalOceanApiClient;
  readonly #resolveSecret: DigitalOceanSecretResolver;
  readonly #knownHostsStore?: KnownHostsStore;
  readonly #stateDir?: string;
  readonly #clock: () => number;
  readonly #sleep: DigitalOceanSleep;
  readonly #generateHostKey: (
    comment?: string,
  ) => Promise<EphemeralHostKeyPair>;
  readonly #readyPollIntervalMs: number;
  readonly #readyTimeoutMs: number;
  readonly #destroyPollIntervalMs: number;
  readonly #destroyPollMaxIntervalMs: number;
  readonly #destroyTimeoutMs: number;

  constructor(ports: DigitalOceanProviderPorts = {}) {
    this.#ssh = ports.ssh ?? defaultSshSpawner;
    this.#clock = ports.clock ?? Date.now;
    this.#sleep = ports.sleep ?? defaultSleep;
    this.#api = new DigitalOceanApiClient({
      apiBaseUrl: ports.apiBaseUrl,
      fetchFn: ports.fetchFn,
      sleep: this.#sleep,
      clock: this.#clock,
      maxRetries: ports.maxApiRetries,
      retryBaseDelayMs: ports.apiRetryBaseDelayMs,
      retryMaxDelayMs: ports.apiRetryMaxDelayMs,
    });
    this.#resolveSecret = ports.resolveSecret ??
      defaultResolveDigitalOceanSecret;
    this.#knownHostsStore = ports.knownHostsStore;
    this.#stateDir = ports.stateDir;
    this.#generateHostKey = ports.generateHostKey ??
      generateEphemeralEd25519HostKey;
    this.#readyPollIntervalMs = ports.readyPollIntervalMs ??
      DEFAULT_DO_READY_POLL_INTERVAL_MS;
    this.#readyTimeoutMs = ports.readyTimeoutMs ?? DEFAULT_DO_READY_TIMEOUT_MS;
    this.#destroyPollIntervalMs = ports.destroyPollIntervalMs ??
      DEFAULT_DO_DESTROY_POLL_INTERVAL_MS;
    this.#destroyPollMaxIntervalMs = ports.destroyPollMaxIntervalMs ??
      DEFAULT_DO_DESTROY_POLL_MAX_INTERVAL_MS;
    this.#destroyTimeoutMs = ports.destroyTimeoutMs ??
      DEFAULT_DO_DESTROY_TIMEOUT_MS;
  }

  #getKnownHostsStore(): KnownHostsStore | undefined {
    return this.#knownHostsStore ??
      (this.#stateDir ? sharedKnownHostsStore(this.#stateDir) : undefined);
  }

  #sshConnection(
    targetKey: string,
    cfg: Pick<
      DigitalOceanStaticConfig,
      "sshUser" | "workspace" | "port" | "sshKeyPath" | "knownHosts"
    >,
    host: string,
  ): SshTargetConnection {
    return {
      host,
      sshUser: cfg.sshUser,
      workspace: cfg.workspace,
      platform: "linux",
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.sshKeyPath ? { sshKeyPath: cfg.sshKeyPath } : {}),
      ...(cfg.knownHosts ? { knownHosts: cfg.knownHosts } : {}),
      ...(this.#stateDir ? { stateDir: this.#stateDir } : {}),
      targetKey,
    };
  }

  async #resolveDropletHost(
    cfg: DigitalOceanStaticConfig,
    signal?: AbortSignal,
  ): Promise<string> {
    const token = await this.#resolveSecret(cfg.apiTokenRef);
    const lookup = await this.#api.getDroplet(token, cfg.dropletId, signal);
    if (lookup.notFound) {
      throw new TargetError(
        "droplet_not_found",
        `DigitalOcean droplet ${cfg.dropletId} does not exist`,
        { status: 404 },
      );
    }
    const ip = selectDropletIpv4(lookup.droplet, cfg.networkType);
    if (!ip) {
      throw new TargetError(
        "address_unavailable",
        `DigitalOcean droplet ${cfg.dropletId} has no ${cfg.networkType} IPv4 address`,
        { status: 502 },
      );
    }
    return ip;
  }

  async #withLifecycleDeadline<T>(
    timeoutMs: number,
    caller: AbortSignal | undefined,
    timeoutError: () => TargetError,
    operation: (
      signal: AbortSignal,
      remainingMs: () => number,
    ) => Promise<T>,
  ): Promise<T> {
    const deadline = this.#clock() + timeoutMs;
    const controller = new AbortController();
    const signal = caller
      ? AbortSignal.any([caller, controller.signal])
      : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const remainingMs = () => {
      const remaining = deadline - this.#clock();
      if (remaining <= 0) controller.abort();
      signal.throwIfAborted();
      return remaining;
    };

    try {
      remainingMs();
      const result = await operation(signal, remainingMs);
      remainingMs();
      return result;
    } catch (error) {
      if (
        controller.signal.aborted && signal.reason === controller.signal.reason
      ) {
        throw timeoutError();
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #destroyAndVerify404(
    token: string,
    dropletId: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#withLifecycleDeadline(
      this.#destroyTimeoutMs,
      signal,
      () =>
        new TargetError(
          "destroy_verification_timeout",
          `DigitalOcean droplet ${dropletId} destruction not confirmed (expected HTTP 404)`,
          { status: 504 },
        ),
      async (operationSignal, remainingMs) => {
        const deleted = await this.#api.deleteDroplet(
          token,
          dropletId,
          operationSignal,
        );
        if (deleted.alreadyGone) return;

        let delayMs = this.#destroyPollIntervalMs;
        while (true) {
          remainingMs();
          const lookup = await this.#api.getDroplet(
            token,
            dropletId,
            operationSignal,
          );
          if (lookup.notFound) return;
          await this.#sleep(Math.min(delayMs, remainingMs()), operationSignal);
          delayMs = Math.min(
            this.#destroyPollMaxIntervalMs,
            Math.max(1, delayMs * 2),
          );
        }
      },
    );
  }

  async #cleanupFailedFork(
    token: string,
    dropletId: number,
    instanceID: string,
    store: KnownHostsStore,
  ): Promise<void> {
    try {
      await this.#destroyAndVerify404(token, dropletId);
    } catch {
      // Best-effort cleanup; durable intent row + otk-inst/otk-install tags allow reaper recovery.
    }
    await store.forget(instanceID).catch(() => {});
  }

  async #probeDropletReadiness(
    conn: SshTargetConnection,
    workspace: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly state: "ready" }
    | { readonly state: "pending"; readonly reason: string }
    | {
      readonly state: "fatal";
      readonly code: string;
      readonly message: string;
    }
  > {
    let exitCode: number | undefined;
    let errorMessage: string | undefined;
    let stderrText = "";

    try {
      for await (
        const ev of sshExec(
          this.#ssh,
          conn,
          {
            argv: [
              "sh",
              "-c",
              DO_READINESS_PROBE_SCRIPT,
              "otk-ready",
              workspace,
            ],
            signal,
          },
          // A read-only readiness check does not need remote command grace.
          { knownHostsStore: this.#knownHostsStore, abortGraceMs: 0 },
        )
      ) {
        if (ev.t === "exit") {
          exitCode = ev.code;
        } else if (ev.t === "error") {
          errorMessage = ev.message;
        } else if (ev.t === "stderr") {
          if (stderrText.length < 1024) {
            try {
              stderrText += textDecoder.decode(decodeBase64(ev.d));
            } catch {
              stderrText += ev.d;
            }
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (HOST_KEY_MISMATCH_PATTERN.test(msg)) {
        return {
          state: "fatal",
          code: "host_key_mismatch",
          message:
            "Droplet SSH host key did not match pre-pinned cloud-init key",
        };
      }
      return { state: "pending", reason: msg };
    }

    if (signal?.aborted) {
      throw new DOMException("Droplet readiness wait aborted", "AbortError");
    }

    if (exitCode === 0) {
      return { state: "ready" };
    }
    if (exitCode === CLOUD_INIT_EXIT_ERROR) {
      return {
        state: "fatal",
        code: "cloud_init_failed",
        message: "Cloud-init reported an error while provisioning droplet",
      };
    }
    if (
      (errorMessage && HOST_KEY_MISMATCH_PATTERN.test(errorMessage)) ||
      HOST_KEY_MISMATCH_PATTERN.test(stderrText)
    ) {
      return {
        state: "fatal",
        code: "host_key_mismatch",
        message: "Droplet SSH host key did not match pre-pinned cloud-init key",
      };
    }
    return {
      state: "pending",
      reason: errorMessage ??
        (exitCode === CLOUD_INIT_EXIT_PENDING
          ? "cloud-init still running"
          : `readiness probe exited with code ${exitCode ?? "unknown"}`),
    };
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
        (config.dropletId === undefined &&
            (config.image !== undefined || config.region !== undefined)
          ? "pool"
          : "static");
      if (mode === "pool") {
        return Promise.resolve(
          validateDigitalOceanPoolConfig(config, options?.existing),
        );
      }
      return Promise.resolve(
        validateDigitalOceanStaticConfig(config, options?.existing),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicDigitalOceanConfig(config);
  }

  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    const raw = typeof config.workspace === "string"
      ? config.workspace.trim()
      : "";
    if (!raw) {
      throw new TargetError(
        "invalid_config",
        "workspace must be an absolute disk-backed path inside the droplet",
        { status: 400 },
      );
    }
    return validateWorkspacePath(raw);
  }

  async status(
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<TargetStatus> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const token = await this.#resolveSecret(cfg.apiTokenRef);
    const lookup = await this.#api.getDroplet(token, cfg.dropletId, signal);
    if (lookup.notFound) {
      return {
        id: target.id,
        state: "stopped",
        workspace: cfg.workspace,
        detail: `DigitalOcean droplet ${cfg.dropletId} not found`,
      };
    }
    const state = mapDigitalOceanState(lookup.droplet.status);
    const address = selectDropletIpv4(lookup.droplet, cfg.networkType);
    return {
      id: target.id,
      state,
      workspace: cfg.workspace,
      ...(address ? { address } : {}),
    };
  }

  async start(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const token = await this.#resolveSecret(cfg.apiTokenRef);
    await this.#api.runDropletAction(token, cfg.dropletId, "power_on", signal);
  }

  async stop(target: TargetRecord, signal?: AbortSignal): Promise<void> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const token = await this.#resolveSecret(cfg.apiTokenRef);
    await this.#api.runDropletAction(token, cfg.dropletId, "shutdown", signal);
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const host = await this.#resolveDropletHost(cfg, input.signal);
    yield* sshExec(
      this.#ssh,
      this.#sshConnection(target.id, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const host = await this.#resolveDropletHost(cfg, input.signal);
    return await sshSync(
      this.#ssh,
      this.#sshConnection(target.id, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    const cfg = validateDigitalOceanStaticConfig(target.config);
    const host = await this.#resolveDropletHost(cfg, input.signal);
    yield* sshPull(
      this.#ssh,
      this.#sshConnection(target.id, cfg, host),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  readonly pool: TargetPoolCapability = {
    validateForkOverrides(pool, overrides) {
      resolveDigitalOceanForkConfig(
        validateDigitalOceanPoolConfig(pool.config),
        overrides,
      );
    },
    fork: async (
      pool: TargetRecord,
      input: TargetPoolForkInput,
      signal?: AbortSignal,
    ): Promise<TargetPoolForkResult> => {
      const poolCfg = resolveDigitalOceanForkConfig(
        validateDigitalOceanPoolConfig(pool.config),
        input.overrides,
      );
      if (signal?.aborted) {
        throw new DOMException("Droplet fork aborted", "AbortError");
      }

      // Require a KnownHostsStore BEFORE creating any billable droplet so we NEVER fall back to TOFU.
      const store = this.#getKnownHostsStore();
      if (!store) {
        throw new TargetError(
          "known_hosts_unavailable",
          "DigitalOcean pool requires stateDir or knownHostsStore to pre-pin SSH host keys",
          { status: 500 },
        );
      }

      const token = await this.#resolveSecret(poolCfg.apiTokenRef);
      const hostKey = await this.#generateHostKey(`otk-${input.instanceID}`);
      const userData = buildCloudInitUserData({
        sshUser: poolCfg.sshUser,
        workspace: poolCfg.workspace,
        hostKey,
        cloudInitExtra: poolCfg.cloudInitExtra,
      });

      const tags = formatDoForkTags(input.instanceID, input.installID);
      const { apiValues: sshKeys } = parseDoSshKeyIds(poolCfg.sshKeyIds);

      const created = await this.#api.createDroplet(
        token,
        {
          name: formatDropletName(input.instanceID, input.name),
          region: poolCfg.region,
          size: poolCfg.size,
          image: parseDoImagePayload(poolCfg.image),
          ssh_keys: sshKeys,
          tags,
          user_data: userData,
          ipv6: false,
          backups: false,
          monitoring: false,
        },
        signal,
      );

      const dropletId = validateDropletId(created.id, "created droplet ID");
      let waitingForAddress = true;

      try {
        return await this.#withLifecycleDeadline(
          this.#readyTimeoutMs,
          signal,
          () =>
            waitingForAddress
              ? new TargetError(
                "droplet_ready_timeout",
                `DigitalOcean droplet ${dropletId} did not become active with a ${poolCfg.networkType} IPv4 address in time`,
                { status: 504 },
              )
              : new TargetError(
                "droplet_ssh_ready_timeout",
                `DigitalOcean droplet ${dropletId} SSH/cloud-init workspace did not become ready in time`,
                { status: 504 },
              ),
          async (operationSignal, remainingMs) => {
            // 1. Poll until droplet is `active` AND has an IPv4 matching `networkType`.
            let droplet = created;
            let ip = droplet.status === "active"
              ? selectDropletIpv4(droplet, poolCfg.networkType)
              : undefined;

            while (droplet.status !== "active" || !ip) {
              await this.#sleep(
                Math.min(this.#readyPollIntervalMs, remainingMs()),
                operationSignal,
              );
              remainingMs();
              const lookup = await this.#api.getDroplet(
                token,
                dropletId,
                operationSignal,
              );
              if (lookup.notFound) {
                throw new TargetError(
                  "droplet_disappeared",
                  `DigitalOcean droplet ${dropletId} disappeared before becoming active`,
                  { status: 502 },
                );
              }
              droplet = lookup.droplet;
              ip = droplet.status === "active"
                ? selectDropletIpv4(droplet, poolCfg.networkType)
                : undefined;
            }

            // 2. Pre-pin the generated Ed25519 public host key BEFORE the first SSH packet (zero internet TOFU!).
            remainingMs();
            waitingForAddress = false;
            const knownHostsLine = formatKnownHostsLine(
              ip,
              hostKey.publicKey,
              poolCfg.port,
            );
            const knownHostsPath = await store.pin(
              input.instanceID,
              knownHostsLine,
            );

            // 3. Wait for SSH + cloud-init completion + writable disk-backed workspace & tmp.
            const probeConn = this.#sshConnection(
              input.instanceID,
              {
                sshUser: poolCfg.sshUser,
                workspace: poolCfg.workspace,
                port: poolCfg.port,
                sshKeyPath: poolCfg.sshKeyPath,
                knownHosts: knownHostsPath,
              },
              ip,
            );

            while (true) {
              remainingMs();
              const probe = await this.#probeDropletReadiness(
                probeConn,
                poolCfg.workspace,
                operationSignal,
              );
              if (probe.state === "ready") {
                break;
              }
              if (probe.state === "fatal") {
                throw new TargetError(probe.code, probe.message, {
                  status: 502,
                });
              }
              await this.#sleep(
                Math.min(this.#readyPollIntervalMs, remainingMs()),
                operationSignal,
              );
            }

            const forkConfig: DigitalOceanStaticConfig = {
              dropletId,
              apiTokenRef: poolCfg.apiTokenRef,
              networkType: poolCfg.networkType,
              sshUser: poolCfg.sshUser,
              workspace: poolCfg.workspace,
              ...(poolCfg.port !== undefined ? { port: poolCfg.port } : {}),
              sshKeyPath: poolCfg.sshKeyPath,
              knownHosts: knownHostsPath,
            };

            const destroyMeta: Record<string, unknown> = {
              provider: this.kind,
              dropletId,
              instanceID: input.instanceID,
              installID: input.installID,
              apiTokenRef: poolCfg.apiTokenRef,
              region: poolCfg.region,
            };

            return {
              externalRef: String(dropletId),
              config: forkConfig,
              destroyMeta,
            };
          },
        );
      } catch (error) {
        await this.#cleanupFailedFork(
          token,
          dropletId,
          input.instanceID,
          store,
        );
        throw error;
      }
    },

    destroy: async (
      destroyMeta: Readonly<Record<string, unknown>>,
      externalRef: string,
      signal?: AbortSignal,
    ): Promise<void> => {
      const meta = parseDestroyMeta(destroyMeta);

      if (externalRef && externalRef.trim()) {
        const refId = validateDropletId(externalRef, "externalRef");
        if (refId !== meta.dropletId) {
          throw new TargetError(
            "destroy_ownership_mismatch",
            "Refusing to destroy DigitalOcean droplet: externalRef does not match destroyMeta dropletId",
            { status: 409 },
          );
        }
      }

      const token = await this.#resolveSecret(meta.apiTokenRef);
      await this.#destroyAndVerify404(token, meta.dropletId, signal);

      if (meta.instanceID) {
        const store = this.#getKnownHostsStore();
        if (store) {
          await store.forget(meta.instanceID).catch(() => {});
        }
      }
    },

    listManaged: async (
      pool: TargetRecord,
      installID: string,
      signal?: AbortSignal,
    ): Promise<readonly TargetManagedInstance[]> => {
      const poolCfg = validateDigitalOceanPoolConfig(pool.config);
      const token = await this.#resolveSecret(poolCfg.apiTokenRef);
      const installTag = formatDoInstallTag(installID);
      const droplets = await this.#api.listDropletsByTag(
        token,
        installTag,
        signal,
      );

      const managed: TargetManagedInstance[] = [];
      for (const droplet of droplets) {
        if (!hasDoInstallTag(droplet.tags, installID)) continue;
        const instanceID = parseDoInstanceTag(droplet.tags);
        if (!instanceID) continue;

        const parsedCreated = droplet.created_at
          ? Date.parse(droplet.created_at)
          : NaN;
        managed.push({
          instanceID,
          externalRef: String(droplet.id),
          destroyMeta: {
            provider: this.kind,
            dropletId: droplet.id,
            instanceID,
            installID,
            apiTokenRef: poolCfg.apiTokenRef,
            region: droplet.region?.slug ?? poolCfg.region,
          },
          ...(Number.isFinite(parsedCreated)
            ? { createdAt: parsedCreated }
            : {}),
        });
      }

      return managed;
    },
  };
}

export function createDigitalOceanProvider(
  ports?: DigitalOceanProviderPorts,
): DigitalOceanProvider {
  return new DigitalOceanProvider(ports);
}
