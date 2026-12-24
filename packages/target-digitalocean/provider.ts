// SPDX-License-Identifier: LGPL-3.0-only
import { decodeBase64 } from "@std/encoding/base64";
import {
  type TargetCapabilities,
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
  type TargetSnapshot,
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
  formatVolumeName,
  hasDoInstallTag,
  OTK_DO_TARGET_TAG,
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
  type DigitalOceanDroplet,
  type DigitalOceanFetch,
  type DigitalOceanSleep,
  type DigitalOceanVolume,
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
import {
  DO_MOUNT_VOLUME_SCRIPT,
  DO_UNMOUNT_VOLUME_SCRIPT,
  findVolumeSnapshot,
  isManagedVolumeSnapshot,
  isPublishedVolumeSnapshot,
  type MountedVolume,
  mountedVolume,
  resolveVolumePlan,
  toTargetVolumeSnapshot,
  volumeCommandArgs,
} from "./volume.ts";

export const DEFAULT_DO_READY_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_DO_READY_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_DO_DESTROY_POLL_INTERVAL_MS = 500;
export const DEFAULT_DO_DESTROY_POLL_MAX_INTERVAL_MS = 5_000;
export const DEFAULT_DO_DESTROY_TIMEOUT_MS = 60_000;
const DO_SNAPSHOT_TIMEOUT_MS = 30 * 60_000;
const DO_VOLUME_SSH_TIMEOUT_MS = 30_000;

export const CLOUD_INIT_EXIT_PENDING = 41;
export const CLOUD_INIT_EXIT_ERROR = 42;

const HOST_KEY_MISMATCH_PATTERN =
  /host key verification failed|remote host identification has changed/i;
const textDecoder = new TextDecoder();

/** Wait for cloud-init, and check workspace writability when a path is supplied. */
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
  'if [ "$#" -gt 0 ]; then',
  '  [ -d "$1" ] && [ -w "$1" ] && [ -d "$1/tmp" ] && [ -w "$1/tmp" ]',
  "fi",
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
  readonly dropletId?: number;
  readonly volumeId?: string;
  readonly apiTokenRef: string;
  readonly instanceID?: string;
  readonly installID?: string;
  readonly region?: string;
  readonly connection?: SshTargetConnection;
  readonly mounted?: MountedVolume;
}

/** A confirmed nonzero exit from the guest's unmount command. */
class VolumeUnmountRefused extends TargetError {}

function parseDestroyMeta(
  raw: Readonly<Record<string, unknown>>,
): DigitalOceanDestroyMeta {
  const dropletId = raw.dropletId === undefined
    ? undefined
    : validateDropletId(raw.dropletId, "destroyMeta.dropletId");
  const volumeId = typeof raw.volumeId === "string" ? raw.volumeId : undefined;
  if (dropletId === undefined && !volumeId) {
    throw new TargetError(
      "invalid_destroy_meta",
      "Missing DigitalOcean resource ID",
      {
        status: 400,
      },
    );
  }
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
  const connection = raw.connection as SshTargetConnection | undefined;
  return {
    dropletId,
    volumeId,
    apiTokenRef,
    instanceID,
    installID,
    region,
    connection,
    mounted: mountedVolume(raw),
  };
}

function externalRefFor(
  meta: Pick<DigitalOceanDestroyMeta, "dropletId" | "volumeId">,
): string {
  return meta.dropletId !== undefined
    ? String(meta.dropletId)
    : `volume:${meta.volumeId}`;
}

/** DigitalOcean static droplet and ephemeral droplet-pool compute target provider. */
export class DigitalOceanProvider implements TargetProvider {
  readonly kind = "digitalocean";
  readonly descriptor = DIGITALOCEAN_DESCRIPTOR;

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
  readonly #volumeLocks = new Map<string, "mount" | "snapshot">();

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
    destroyMeta: Record<string, unknown>,
    instanceID: string,
    store: KnownHostsStore,
  ): Promise<void> {
    try {
      if (
        typeof destroyMeta.volumeName === "string" &&
        destroyMeta.volumeId === undefined &&
        typeof destroyMeta.installID === "string"
      ) {
        const tag = formatDoInstallTag(destroyMeta.installID);
        // POST can succeed even when its response was lost. Look for the exact
        // tagged allocation without replaying the create request.
        const orphan = await this.#withLifecycleDeadline(
          this.#destroyTimeoutMs,
          undefined,
          () =>
            new TargetError(
              "volume_inventory_timeout",
              "DigitalOcean volume lookup timed out",
            ),
          async (signal) => {
            const volumes = await this.#api.listVolumesByTag(
              token,
              tag,
              signal,
            );
            return volumes.find((volume) =>
              volume.name === destroyMeta.volumeName &&
              volume.region.slug === destroyMeta.region &&
              volume.tags?.includes(OTK_DO_TARGET_TAG) &&
              parseDoInstanceTag(volume.tags) === instanceID
            );
          },
        );
        if (orphan) destroyMeta.volumeId = orphan.id;
      }
      if (
        destroyMeta.dropletId !== undefined ||
        destroyMeta.volumeId !== undefined
      ) {
        await this.#destroyResources(token, parseDestroyMeta(destroyMeta));
      }
      await store.forget(instanceID).catch(() => {});
    } catch {
      // Best-effort cleanup; durable intent row + otk-inst/otk-install tags allow reaper recovery.
    }
  }

  #acquireVolumeLock(volumeId: string, operation: "mount" | "snapshot"): void {
    const activeOperation = this.#volumeLocks.get(volumeId);
    if (activeOperation) {
      throw new TargetError(
        "conflict",
        `A volume ${activeOperation} is already in progress for volume ${volumeId}`,
        { status: 409 },
      );
    }
    this.#volumeLocks.set(volumeId, operation);
  }

  async #runVolumeCommand(
    conn: SshTargetConnection,
    volume: MountedVolume,
    operation: "mount" | "unmount",
    signal?: AbortSignal,
  ): Promise<void> {
    let exit: Extract<TargetExecEvent, { t: "exit" }> | undefined;
    const error = () => {
      const ErrorType =
        operation === "unmount" && exit && exit.code !== 0 && !exit.signal
          ? VolumeUnmountRefused
          : TargetError;
      return new ErrorType(
        `volume_${operation}_failed`,
        `Could not ${operation} DigitalOcean volume ${volume.volumeId} at ${volume.mount}`,
        { status: operation === "unmount" ? 409 : 502 },
      );
    };
    await this.#withLifecycleDeadline(
      DO_VOLUME_SSH_TIMEOUT_MS,
      signal,
      error,
      async (operationSignal) => {
        const script = operation === "mount"
          ? DO_MOUNT_VOLUME_SCRIPT
          : DO_UNMOUNT_VOLUME_SCRIPT;
        for await (
          const event of sshExec(
            this.#ssh,
            conn,
            {
              argv: volumeCommandArgs(script, volume, conn.sshUser),
              signal: operationSignal,
            },
            {
              knownHostsStore: this.#knownHostsStore,
              prepareWorkspaceTmp: false,
            },
          )
        ) {
          if (event.t === "exit") exit = event;
        }
        if (exit?.code !== 0) throw error();
      },
    );
  }

  async #tryDetachVolume(
    token: string,
    meta: DigitalOceanDestroyMeta,
    volumeID: string,
    dropletID: number,
    signal?: AbortSignal,
  ): Promise<void> {
    // Droplet deletion releases the attachment even if a guest or detach action fails.
    try {
      await this.#withLifecycleDeadline(
        this.#destroyTimeoutMs,
        signal,
        () =>
          new TargetError(
            "volume_detach_timeout",
            "DigitalOcean volume detach timed out",
          ),
        async (operationSignal) => {
          const volume = await this.#api.getVolume(
            token,
            volumeID,
            operationSignal,
          );
          if (!volume?.droplet_ids?.includes(dropletID)) return;
          const action = await this.#api.volumeAction(token, volumeID, {
            type: "detach",
            droplet_id: dropletID,
            region: meta.region ?? volume.region.slug,
          }, operationSignal);
          await this.#api.waitForVolumeAction(
            token,
            volumeID,
            action,
            this.#destroyPollIntervalMs,
            operationSignal,
          );
        },
      );
    } catch {
      signal?.throwIfAborted();
    }
  }

  async #destroyVolumeAndVerify404(
    token: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#withLifecycleDeadline(
      this.#destroyTimeoutMs,
      signal,
      () =>
        new TargetError(
          "destroy_verification_timeout",
          `DigitalOcean volume ${id} destruction not confirmed (expected HTTP 404)`,
          { status: 504 },
        ),
      async (operationSignal, remainingMs) => {
        let deleteRequested = false;
        while (true) {
          remainingMs();
          const volume = await this.#api.getVolume(token, id, operationSignal);
          if (!volume) return;
          if (!deleteRequested && !volume.droplet_ids?.length) {
            await this.#api.deleteVolume(token, id, operationSignal);
            deleteRequested = true;
            continue;
          }
          await this.#sleep(
            Math.min(this.#destroyPollIntervalMs, remainingMs()),
            operationSignal,
          );
        }
      },
    );
  }

  async #destroyResources(
    token: string,
    meta: DigitalOceanDestroyMeta,
    signal?: AbortSignal,
  ): Promise<void> {
    const dropletID = meta.dropletId ??
      await this.#findAttachedForkDroplet(token, meta, signal);
    if (meta.volumeId && dropletID !== undefined) {
      if (meta.mounted && meta.connection) {
        await this.#runVolumeCommand(
          meta.connection,
          meta.mounted,
          "unmount",
          signal,
        ).catch(() => {});
      }
      await this.#tryDetachVolume(
        token,
        meta,
        meta.volumeId,
        dropletID,
        signal,
      );
    }
    if (dropletID !== undefined) {
      await this.#destroyAndVerify404(token, dropletID, signal);
    }
    if (meta.volumeId) {
      await this.#destroyVolumeAndVerify404(token, meta.volumeId, signal);
    }
  }

  async #findAttachedForkDroplet(
    token: string,
    meta: DigitalOceanDestroyMeta,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    if (!meta.volumeId || !meta.instanceID || !meta.installID) return undefined;
    const volume = await this.#api.getVolume(token, meta.volumeId, signal);
    for (const id of volume?.droplet_ids ?? []) {
      const lookup = await this.#api.getDroplet(token, id, signal);
      if (
        !lookup.notFound &&
        hasDoInstallTag(lookup.droplet.tags, meta.installID) &&
        parseDoInstanceTag(lookup.droplet.tags) === meta.instanceID
      ) return id;
    }
    return undefined;
  }

  async #probeDropletReadiness(
    conn: SshTargetConnection,
    workspace: string | undefined,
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
              ...(workspace ? [workspace] : []),
            ],
            signal,
          },
          // A read-only readiness check does not need remote command grace.
          {
            knownHostsStore: this.#knownHostsStore,
            abortGraceMs: 0,
            prepareWorkspaceTmp: false,
          },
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

  async #withReadyDroplet<T>(
    token: string,
    {
      dropletId,
      networkType,
      initialDroplet,
      workspace,
      connect,
      onReady,
    }: {
      dropletId: number;
      networkType: DigitalOceanStaticConfig["networkType"];
      initialDroplet?: DigitalOceanDroplet;
      workspace?: string;
      connect: (ip: string) =>
        | SshTargetConnection
        | Promise<SshTargetConnection>;
      onReady: (conn: SshTargetConnection, signal: AbortSignal) => Promise<T>;
    },
    signal?: AbortSignal,
  ): Promise<T> {
    let waitingForAddress = true;
    return await this.#withLifecycleDeadline(
      this.#readyTimeoutMs,
      signal,
      () =>
        waitingForAddress
          ? new TargetError(
            "droplet_ready_timeout",
            `DigitalOcean droplet ${dropletId} did not become active with a ${networkType} IPv4 address in time`,
            { status: 504 },
          )
          : new TargetError(
            "droplet_ssh_ready_timeout",
            `DigitalOcean droplet ${dropletId} SSH/cloud-init workspace did not become ready in time`,
            { status: 504 },
          ),
      async (operationSignal, remainingMs) => {
        let droplet = initialDroplet;
        let ip: string | undefined;
        while (!ip) {
          if (droplet?.status === "active") {
            ip = selectDropletIpv4(droplet, networkType);
            if (ip) break;
          }
          if (droplet) {
            await this.#sleep(
              Math.min(this.#readyPollIntervalMs, remainingMs()),
              operationSignal,
            );
          }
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
        }

        remainingMs();
        waitingForAddress = false;
        const connection = await connect(ip);
        while (true) {
          remainingMs();
          const probe = await this.#probeDropletReadiness(
            connection,
            workspace,
            operationSignal,
          );
          if (probe.state === "ready") {
            return await onReady(connection, operationSignal);
          }
          if (probe.state === "fatal") {
            throw new TargetError(probe.code, probe.message, { status: 502 });
          }
          await this.#sleep(
            Math.min(this.#readyPollIntervalMs, remainingMs()),
            operationSignal,
          );
        }
      },
    );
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

  snapshotCapabilitiesFor(
    config: Readonly<Record<string, unknown>>,
  ): TargetCapabilities["snapshots"] {
    return mountedVolume(config)
      ? this.descriptor.supportedCapabilities.snapshots
      : undefined;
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
    const volume = mountedVolume(target.config);
    if (volume) this.#acquireVolumeLock(volume.volumeId, "mount");
    try {
      const token = await this.#resolveSecret(cfg.apiTokenRef);
      await this.#api.runDropletAction(
        token,
        cfg.dropletId,
        "power_on",
        signal,
      );
      if (volume) {
        await this.#withReadyDroplet(token, {
          dropletId: cfg.dropletId,
          networkType: cfg.networkType,
          // A pre-existing fork may have no writable workspace until we mount it.
          connect: (ip) => this.#sshConnection(target.id, cfg, ip),
          onReady: (connection, operationSignal) =>
            this.#runVolumeCommand(
              connection,
              volume,
              "mount",
              operationSignal,
            ),
        }, signal);
      }
    } finally {
      if (volume) this.#volumeLocks.delete(volume.volumeId);
    }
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

  #requireMountedVolume(target: TargetRecord): MountedVolume {
    const volume = mountedVolume(target.config);
    if (!volume) {
      throw new TargetError(
        "invalid_request",
        "This DigitalOcean target has no mounted block volume",
        { status: 400 },
      );
    }
    return volume;
  }

  async #publishVolumeSnapshot(
    token: string,
    volumeID: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<TargetSnapshot> {
    return await this.#withLifecycleDeadline(
      DO_SNAPSHOT_TIMEOUT_MS,
      signal,
      () =>
        new TargetError(
          "snapshot_publication_timeout",
          "DigitalOcean volume snapshot did not become ready",
          { status: 504 },
        ),
      async (operationSignal, remainingMs) => {
        const created = await this.#api.createVolumeSnapshot(
          token,
          volumeID,
          { name, tags: [OTK_DO_TARGET_TAG] },
          operationSignal,
        );
        while (true) {
          const snapshot = await this.#api.getSnapshot(
            token,
            created.id,
            operationSignal,
          );
          if (snapshot && isPublishedVolumeSnapshot(snapshot)) {
            if (
              !isManagedVolumeSnapshot(snapshot) ||
              snapshot.resource_id !== volumeID
            ) {
              throw new TargetError(
                "do_api_error",
                "Published snapshot does not match the OTK volume",
                { status: 502 },
              );
            }
            return toTargetVolumeSnapshot(snapshot);
          }
          await this.#sleep(
            Math.min(this.#readyPollIntervalMs, remainingMs()),
            operationSignal,
          );
        }
      },
    );
  }

  readonly snapshots: NonNullable<TargetProvider["snapshots"]> = {
    list: async (target, signal) => {
      this.#requireMountedVolume(target);
      const cfg = validateDigitalOceanStaticConfig(target.config);
      const token = await this.#resolveSecret(cfg.apiTokenRef);
      return (await this.#api.listVolumeSnapshots(token, signal))
        .filter(isManagedVolumeSnapshot).map(toTargetVolumeSnapshot);
    },
    create: async (target, name, signal): Promise<TargetSnapshot> => {
      const volume = this.#requireMountedVolume(target);
      const { volumeId } = volume;
      this.#acquireVolumeLock(volumeId, "snapshot");
      try {
        const cfg = validateDigitalOceanStaticConfig(target.config);
        const token = await this.#resolveSecret(cfg.apiTokenRef);
        const attachment = await this.#api.getVolume(token, volumeId, signal);
        if (
          attachment?.droplet_ids?.length !== 1 ||
          attachment.droplet_ids[0] !== cfg.dropletId
        ) {
          throw new TargetError(
            "volume_not_attached",
            "DigitalOcean volume is not exclusively attached to this droplet",
            { status: 409 },
          );
        }
        const host = await this.#resolveDropletHost(cfg, signal);
        const connection = this.#sshConnection(target.id, cfg, host);
        signal?.throwIfAborted();
        let reconcile = true;
        let snapshotFailed = false;
        try {
          // Once started, let unmount report its outcome even if the caller leaves.
          await this.#runVolumeCommand(connection, volume, "unmount");
          return await this.#publishVolumeSnapshot(
            token,
            volumeId,
            name,
            signal,
          );
        } catch (error) {
          snapshotFailed = true;
          // Without a confirmed refusal, unmount may have completed before SSH failed.
          reconcile = !(error instanceof VolumeUnmountRefused);
          throw error;
        } finally {
          // A disconnected or cancelled caller must not stop workspace restoration.
          if (reconcile) {
            const remount = this.#runVolumeCommand(connection, volume, "mount");
            if (snapshotFailed) {
              await remount.catch((error) => {
                console.warn(
                  `Could not reconcile mount for DigitalOcean volume ${volumeId}`,
                  error,
                );
              });
            } else {
              await remount;
            }
          }
        }
      } finally {
        this.#volumeLocks.delete(volumeId);
      }
    },
    revert: () =>
      Promise.reject(
        new TargetError(
          "unsupported",
          "DigitalOcean volume snapshots can be used to create a new fork",
          { status: 400 },
        ),
      ),
    delete: async (target, nameOrID, signal) => {
      this.#requireMountedVolume(target);
      const cfg = validateDigitalOceanStaticConfig(target.config);
      const token = await this.#resolveSecret(cfg.apiTokenRef);
      const snapshot = await findVolumeSnapshot(
        this.#api,
        token,
        nameOrID,
        signal,
      );
      if (!isManagedVolumeSnapshot(snapshot)) {
        throw new TargetError(
          "forbidden",
          "Only otk-target-tagged DigitalOcean volume snapshots can be deleted",
          { status: 403 },
        );
      }
      await this.#api.deleteSnapshot(token, snapshot.id, signal);
    },
  };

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
      const defaults = validateDigitalOceanPoolConfig(pool.config);
      const poolCfg = resolveDigitalOceanForkConfig(defaults, input.overrides);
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
      const volumePlan = await resolveVolumePlan(
        this.#api,
        token,
        poolCfg,
        defaults,
        Object.hasOwn(input.overrides ?? {}, "region"),
        signal,
      );
      const region = volumePlan?.region ?? poolCfg.region;
      const hostKey = await this.#generateHostKey(`otk-${input.instanceID}`);
      const userData = buildCloudInitUserData({
        sshUser: poolCfg.sshUser,
        workspace: poolCfg.workspace,
        hostKey,
        cloudInitExtra: poolCfg.cloudInitExtra,
      });

      const tags = formatDoForkTags(input.instanceID, input.installID);
      const { apiValues: sshKeys } = parseDoSshKeyIds(poolCfg.sshKeyIds);

      let mounted: MountedVolume | undefined;
      const destroyMeta: Record<string, unknown> = {
        provider: this.kind,
        instanceID: input.instanceID,
        installID: input.installID,
        apiTokenRef: poolCfg.apiTokenRef,
        region,
      };
      try {
        if (volumePlan) {
          const name = formatVolumeName(input.instanceID);
          destroyMeta.volumeName = name;
          destroyMeta.mount = volumePlan.mount;
          const volume = await this.#api.createVolume(token, {
            name,
            region,
            size_gigabytes: volumePlan.sizeGb,
            ...(volumePlan.snapshotID
              ? { snapshot_id: volumePlan.snapshotID }
              : { filesystem_type: "ext4" }),
            tags,
          }, signal);
          mounted = {
            volumeId: volume.id,
            volumeName: name,
            mount: volumePlan.mount,
          };
          Object.assign(destroyMeta, mounted);
          input.recordDestroyMeta?.(externalRefFor(mounted), destroyMeta);
          if (volume.name !== name || volume.region.slug !== region) {
            throw new TargetError(
              "do_api_error",
              "DigitalOcean created a volume with an unexpected name or region",
              { status: 502 },
            );
          }
        }
        const created = await this.#api.createDroplet(
          token,
          {
            name: formatDropletName(input.instanceID, input.name),
            region,
            size: poolCfg.size,
            image: parseDoImagePayload(poolCfg.image),
            ssh_keys: sshKeys,
            tags,
            user_data: userData,
            ipv6: false,
            backups: false,
            monitoring: false,
            ...(mounted ? { volumes: [mounted.volumeId] } : {}),
          },
          signal,
        );
        const dropletId = validateDropletId(created.id, "created droplet ID");
        destroyMeta.dropletId = dropletId;
        if (mounted) input.recordDestroyMeta?.(String(dropletId), destroyMeta);
        return await this.#withReadyDroplet(token, {
          dropletId,
          networkType: poolCfg.networkType,
          initialDroplet: created,
          workspace: poolCfg.workspace,
          connect: async (ip) => {
            // Pre-pin the generated Ed25519 host key before the first SSH packet.
            const knownHostsLine = formatKnownHostsLine(
              ip,
              hostKey.publicKey,
              poolCfg.port,
            );
            const knownHostsPath = await store.pin(
              input.instanceID,
              knownHostsLine,
            );

            return this.#sshConnection(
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
          },
          onReady: async (connection, operationSignal) => {
            if (mounted) {
              destroyMeta.connection = connection;
              input.recordDestroyMeta?.(String(dropletId), destroyMeta);
              await this.#runVolumeCommand(
                connection,
                mounted,
                "mount",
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
              knownHosts: connection.knownHosts,
              ...(mounted ? { ...mounted, region } : {}),
              ...(volumePlan?.snapshotID
                ? { volumeSnapshotId: volumePlan.snapshotID }
                : {}),
            };

            return {
              externalRef: String(dropletId),
              config: forkConfig,
              destroyMeta,
            };
          },
        }, signal);
      } catch (error) {
        await this.#cleanupFailedFork(
          token,
          destroyMeta,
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
        if (externalRef.trim() !== externalRefFor(meta)) {
          throw new TargetError(
            "destroy_ownership_mismatch",
            "Refusing to destroy DigitalOcean resources: externalRef does not match destroy metadata",
            { status: 409 },
          );
        }
      }

      const token = await this.#resolveSecret(meta.apiTokenRef);
      await this.#destroyResources(token, meta, signal);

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
      const [droplets, volumes] = await Promise.all([
        this.#api.listDropletsByTag(token, installTag, signal),
        this.#api.listVolumesByTag(token, installTag, signal),
      ]);

      const instances = new Map<string, {
        droplet?: DigitalOceanDroplet;
        volume?: DigitalOceanVolume;
      }>();
      for (const droplet of droplets) {
        if (!hasDoInstallTag(droplet.tags, installID)) continue;
        const instanceID = parseDoInstanceTag(droplet.tags);
        if (!instanceID) continue;

        instances.set(instanceID, { droplet });
      }
      for (const volume of volumes) {
        if (!volume.tags?.includes(OTK_DO_TARGET_TAG)) continue;
        const instanceID = parseDoInstanceTag(volume.tags);
        if (!instanceID || volume.name !== formatVolumeName(instanceID)) {
          continue;
        }
        const resources = instances.get(instanceID) ?? {};
        resources.volume = volume;
        instances.set(instanceID, resources);
      }
      return [...instances].map(([instanceID, { droplet, volume }]) => {
        const createdAt = Date.parse(
          droplet?.created_at ?? volume?.created_at ?? "",
        );
        const meta = {
          ...(droplet ? { dropletId: droplet.id } : {}),
          ...(volume ? { volumeId: volume.id, volumeName: volume.name } : {}),
        };
        return {
          instanceID,
          externalRef: externalRefFor(meta),
          destroyMeta: {
            provider: this.kind,
            ...meta,
            instanceID,
            installID,
            apiTokenRef: poolCfg.apiTokenRef,
            region: volume?.region.slug ?? droplet?.region?.slug ??
              poolCfg.region,
          },
          ...(Number.isFinite(createdAt) ? { createdAt } : {}),
        };
      });
    },
  };
}

export function createDigitalOceanProvider(
  ports?: DigitalOceanProviderPorts,
): DigitalOceanProvider {
  return new DigitalOceanProvider(ports);
}
