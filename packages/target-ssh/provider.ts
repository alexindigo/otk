// SPDX-License-Identifier: LGPL-3.0-only
import type {
  TargetDiscoverOptions,
  TargetExecEvent,
  TargetExecInput,
  TargetPreset,
  TargetProvider,
  TargetPullEvent,
  TargetPullInput,
  TargetRecord,
  TargetState,
  TargetStatus,
  TargetSyncInput,
  TargetSyncResult,
} from "@otk/target-contract";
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
  publicSshTargetConfig,
  SSH_TARGET_DESCRIPTOR,
  type SshTargetConfig,
  validateSshTargetConfig,
} from "./config.ts";
import {
  createSshQmRunner,
  discoverProxmoxQemuVms,
  type QmRunner,
} from "./discover.ts";

/** Default bounded timeout for `SshTargetProvider.status()` SSH reachability probes. */
export const DEFAULT_SSH_STATUS_TIMEOUT_MS = 5_000;

export interface SshTargetProviderPorts {
  readonly ssh?: SshSpawner;
  readonly qm?: QmRunner;
  readonly knownHostsStore?: KnownHostsStore;
  readonly stateDir?: string;
  readonly statusTimeoutMs?: number;
}

const UNREACHABLE_PATTERN =
  /connection refused|no route to host|network is unreachable|host is down|operation timed out|connection timed out|could not resolve hostname|name or service not known|temporary failure in name resolution/i;

function classifyProbeError(message: string, timedOut: boolean): TargetState {
  if (timedOut || UNREACHABLE_PATTERN.test(message)) {
    return "stopped";
  }
  return "error";
}

/** Static SSH host / LAN VM provider (Linux, macOS, and Windows) backed by `@otk/target-ssh-core`. */
export class SshTargetProvider implements TargetProvider {
  readonly kind = "ssh-target";
  readonly descriptor = SSH_TARGET_DESCRIPTOR;
  readonly #ssh: SshSpawner;
  readonly #qmOverride?: QmRunner;
  readonly #knownHostsStore?: KnownHostsStore;
  readonly #stateDir?: string;
  readonly #statusTimeoutMs: number;

  constructor(ports: SshTargetProviderPorts = {}) {
    this.#ssh = ports.ssh ?? defaultSshSpawner;
    this.#qmOverride = ports.qm;
    this.#knownHostsStore = ports.knownHostsStore;
    this.#stateDir = ports.stateDir;
    this.#statusTimeoutMs = ports.statusTimeoutMs ??
      DEFAULT_SSH_STATUS_TIMEOUT_MS;
  }

  discover(options?: TargetDiscoverOptions): Promise<readonly TargetPreset[]> {
    const qm = this.#qmOverride ??
      createSshQmRunner(this.#ssh, {
        knownHostsStore: this.#knownHostsStore,
        stateDir: this.#stateDir,
      });
    return discoverProxmoxQemuVms(qm, options);
  }

  validateConfig(
    config: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>> {
    return Promise.resolve(validateSshTargetConfig(config));
  }

  publicConfig(
    config: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    return publicSshTargetConfig(config);
  }

  workspaceOf(config: Readonly<Record<string, unknown>>): string {
    return validateSshTargetConfig(config).workspace;
  }

  #sshConnection(
    target: TargetRecord,
    cfg: SshTargetConfig,
  ): SshTargetConnection {
    return {
      host: cfg.host,
      sshUser: cfg.sshUser,
      workspace: cfg.workspace,
      platform: cfg.platform,
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      ...(cfg.sshKeyPath ? { sshKeyPath: cfg.sshKeyPath } : {}),
      ...(cfg.knownHosts ? { knownHosts: cfg.knownHosts } : {}),
      ...(cfg.hostKeyAlias ? { hostKeyAlias: cfg.hostKeyAlias } : {}),
      ...(this.#stateDir ? { stateDir: this.#stateDir } : {}),
      targetKey: target.id,
    };
  }

  async status(
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<TargetStatus> {
    const cfg = validateSshTargetConfig(target.config);
    if (signal?.aborted) {
      throw new DOMException("Status probe aborted", "AbortError");
    }

    const probeAbort = new AbortController();
    let timedOut = false;
    const onParentAbort = () => probeAbort.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      probeAbort.abort();
    }, this.#statusTimeoutMs);

    try {
      let exitCode: number | undefined;
      let errorDetail: string | undefined;
      const probeArgv = cfg.platform === "windows"
        ? ["cmd.exe", "/c", "exit", "0"]
        : ["true"];
      for await (
        const ev of sshExec(
          this.#ssh,
          this.#sshConnection(target, cfg),
          { argv: probeArgv, signal: probeAbort.signal },
          {
            knownHostsStore: this.#knownHostsStore,
            abortGraceMs: Math.min(500, this.#statusTimeoutMs),
          },
        )
      ) {
        if (ev.t === "exit") {
          exitCode = ev.code;
        } else if (ev.t === "error") {
          errorDetail = ev.message;
        }
      }

      if (signal?.aborted) {
        throw new DOMException("Status probe aborted", "AbortError");
      }
      if (exitCode === 0) {
        return {
          id: target.id,
          state: "running",
          workspace: cfg.workspace,
          address: cfg.host,
        };
      }
      if (timedOut) {
        return {
          id: target.id,
          state: "stopped",
          workspace: cfg.workspace,
          address: cfg.host,
          detail: "SSH reachability probe timed out",
        };
      }
      if (errorDetail) {
        return {
          id: target.id,
          state: classifyProbeError(errorDetail, false),
          workspace: cfg.workspace,
          address: cfg.host,
          detail: errorDetail,
        };
      }
      return {
        id: target.id,
        state: "error",
        workspace: cfg.workspace,
        address: cfg.host,
        detail: exitCode !== undefined
          ? `SSH probe exited with code ${exitCode}`
          : "SSH probe failed",
      };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        id: target.id,
        state: classifyProbeError(message, timedOut),
        workspace: cfg.workspace,
        address: cfg.host,
        detail: timedOut ? "SSH reachability probe timed out" : message,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async *exec(
    target: TargetRecord,
    input: TargetExecInput,
  ): AsyncIterable<TargetExecEvent> {
    const cfg = validateSshTargetConfig(target.config);
    yield* sshExec(
      this.#ssh,
      this.#sshConnection(target, cfg),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async sync(
    target: TargetRecord,
    input: TargetSyncInput,
  ): Promise<TargetSyncResult> {
    const cfg = validateSshTargetConfig(target.config);
    return await sshSync(
      this.#ssh,
      this.#sshConnection(target, cfg),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }

  async *pull(
    target: TargetRecord,
    input: TargetPullInput,
  ): AsyncIterable<TargetPullEvent> {
    const cfg = validateSshTargetConfig(target.config);
    yield* sshPull(
      this.#ssh,
      this.#sshConnection(target, cfg),
      input,
      { knownHostsStore: this.#knownHostsStore },
    );
  }
}

export function createSshTargetProvider(
  ports?: SshTargetProviderPorts,
): SshTargetProvider {
  return new SshTargetProvider(ports);
}
