// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { dirname, isAbsolute, join, relative } from "@std/path";
import type {
  ProgramContainerStatus,
  SignInTerminalLaunch,
} from "@otk/protocol";
import { OperationFailure } from "@otk/protocol";
import { setTimeout as delay } from "node:timers/promises";
import {
  type DockerConfig,
  dockerPrivateHome,
  templateOf,
  validateMounts,
} from "./config.ts";
import { createImageDriftChecker } from "./image.ts";
import { type PodmanRunner, runPodman } from "./podman.ts";
import { containerSignIn } from "./sign-in.ts";
import {
  register,
  type Registration,
  RegistrationMismatch,
  removeFile,
  writePrivate,
} from "./registration.ts";
import { ensureReleases, type ReleaseFiles } from "./releases.ts";
import { type TemplateUpdate, templateUpdate } from "./template-changes.ts";
import type { PathOverride } from "./path-overrides.ts";
import {
  openCodePublishArgs,
  openCodeRouteURL,
  planOpenCodeRoute,
  readOpenCodePublication,
} from "./tcp-routes.ts";
import {
  isInjected,
  type LoadedContainerTemplate,
  validateContainerTemplate,
} from "./template.ts";
import {
  type DockerSigning,
  launchSigningProgram,
  launchSshProgram,
  legacySigningEnvironment,
} from "./signing.ts";
import {
  type DockerTargets,
  launchAdbProgram,
  launchTargetsProgram,
} from "./targets.ts";
import { mergeGitConfig, renderGitConfigEnv } from "./git-config.ts";
import {
  launchFingerprint,
  type LaunchSnapshot,
  loadSnapshot,
  NeedsRecovery,
  saveSnapshot,
  validContainerID,
} from "./snapshot.ts";
import { VerificationUnavailable, verifyPodmanRead } from "./verification.ts";
import type { ContainerStart } from "./environment-view.ts";

const nativeDb = ".local/share/opencode/opencode.db";
const nativeTmp = ".cache/opencode/tmp";
const nativeBinary = "/usr/local/lib/otk/opencode";
const cliBinary = "/usr/local/bin/opencode";

/** Default container PID ceiling; overrides Podman's default 2048 limit for dev workloads. */
export const DEFAULT_CONTAINER_PIDS_LIMIT = 16384;

/** Build the `--pids-limit` argv pair passed to `podman run`. */
export function containerPidsLimitArgs(
  limit: number = DEFAULT_CONTAINER_PIDS_LIMIT,
): readonly ["--pids-limit", string] {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError(
      `Container PID limit must be a positive integer, got ${limit}`,
    );
  }
  return ["--pids-limit", String(limit)];
}
type Bind = readonly [string, "ro" | "rw"];
type PreparedLaunch = { binds: readonly Bind[]; releases?: ReleaseFiles };
const cliWrapper = `#!/bin/sh
if [ "\${1-}" = serve ] || [ -z "\${OTK_OPENCODE_SERVER-}" ]; then
  exec ${nativeBinary} "$@"
fi
exec ${nativeBinary} --server "$OTK_OPENCODE_SERVER" "$@"
`;

export interface DockerPaths {
  control: string;
  home: string;
  env: string;
  cli: string;
  serviceFile: string;
  activeServiceFile: string;
  db: string;
}

export function dockerPaths(config: DockerConfig): DockerPaths {
  const control = join(config.data, "otk");
  const home = dockerPrivateHome(config.data);
  return {
    control,
    home,
    env: join(control, "env"),
    cli: join(control, "opencode-cli"),
    serviceFile: join(control, "service.json"),
    activeServiceFile: join(control, "active-service.json"),
    db: join(home, nativeDb),
  };
}

async function preparePrivateHome(
  home: string,
  privateHome: string,
  destinations: readonly string[],
  fileDestinations: readonly string[],
): Promise<void> {
  const dirs = new Set([
    ".config",
    dirname(nativeDb),
    ".local/state/opencode",
    nativeTmp,
  ]);
  for (const dest of destinations) {
    const path = relative(home, dest);
    // Only HOME's own destinations belong in its private bind source.
    if (path && path !== ".." && !path.startsWith("../") && !isAbsolute(path)) {
      dirs.add(path);
    }
  }

  const prepared = new Set<string>();
  async function mkdir(path: string): Promise<void> {
    if (prepared.has(path)) return;
    try {
      await Deno.mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      // Check each component before stepping into it. Do not resolve even
      // internal links: Podman sees the same link in a different filesystem.
      if (!(await Deno.lstat(path)).isDirectory) {
        throw new Error(
          `Docker private home path is not a real directory: ${path}`,
        );
      }
    }
    prepared.add(path);
  }
  await mkdir(privateHome);
  for (const dir of dirs) {
    let path = privateHome;
    for (const part of dir.split("/")) {
      path = join(path, part);
      await mkdir(path);
    }
  }
  for (const dest of fileDestinations) {
    const rel = relative(home, dest);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
      continue;
    }
    const target = join(privateHome, rel);
    try {
      const file = await Deno.open(target, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      file.close();
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      if (!(await Deno.lstat(target)).isFile) {
        throw new Error(
          `Docker private home path is not a real file: ${target}`,
        );
      }
    }
  }
}

async function prepareBindDestinations(binds: readonly Bind[]) {
  const dirs: string[] = [];
  const files: string[] = [];
  for (const [path, mode] of binds) {
    if (mode === "ro" && (await Deno.stat(path)).isFile) {
      dirs.push(dirname(path));
      files.push(path);
    } else dirs.push(path);
  }
  return { dirs, files };
}

export type DockerStatus = ProgramContainerStatus;

export interface InstancePorts {
  initialConfig?: () => Promise<DockerConfig>;
  runner?: PodmanRunner;
  fetcher?: typeof fetch;
  releases?: typeof ensureReleases;
  readyTimeout?: number;
  choosePort?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (level: "info" | "warn", message: string) => void;
  status?: (
    status: DockerStatus,
    cause?: unknown,
    start?: ContainerStart,
  ) => void;
  recordPlaceEpoch?: (place: string, marker: string) => number;
  signing?: DockerSigning;
  targets?: DockerTargets;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

interface ContainerInspection {
  Id: string;
  Config: { Labels: Record<string, string>; Env: string[] };
  State: { Status: string; Running: boolean; StartedAt?: unknown };
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean }[];
}

const exited = ({ State }: Pick<ContainerInspection, "State">) =>
  State.Running === false && ["exited", "stopped"].includes(State.Status);

/** A completed wait can belong to the prior start of the same container ID. */
export function observedContainerExit(
  container: Pick<ContainerInspection, "State"> | undefined,
  result: { code: number; stdout: string },
): boolean {
  if (container && exited(container)) return true;
  return (!container || container.State.Running) && result.code === 0 &&
    /^\d+$/.test(result.stdout.trim());
}

export class DockerInstance {
  readonly #config: DockerConfig;
  readonly #paths: DockerPaths;
  readonly #name: string;
  readonly #run: PodmanRunner;
  readonly #imageDrift: ReturnType<typeof createImageDriftChecker>;
  readonly #ports: InstancePorts;
  #snapshot?: LaunchSnapshot;
  #watch?: { abort: AbortController; done: Promise<void> };
  #port?: number;
  #version?: string;
  readonly #signIns = new Set<SignInTerminalLaunch>();
  #signing?: Awaited<ReturnType<DockerSigning["open"]>>;
  #targets?: Awaited<ReturnType<DockerTargets["open"]>>;

  constructor(config: DockerConfig, ports: InstancePorts) {
    this.#config = config;
    this.#paths = dockerPaths(config);
    this.#name = `otk-oc-${config.instance}`;
    this.#run = ports.runner ?? runPodman;
    this.#imageDrift = createImageDriftChecker(this.#run);
    this.#ports = ports;
  }

  get loginCommands(): readonly string[] {
    if (this.#port === undefined) return [];
    const exec = `podman exec -it ${this.#name}`;
    const cfg = this.#snapshot?.config;
    return [
      `${exec} opencode auth login`,
      ...(cfg && isInjected(cfg) && cfg.claude
        ? [`${exec} claude auth login --claudeai`]
        : []),
    ];
  }

  get running(): boolean {
    return this.#port !== undefined;
  }

  get admittedVersion(): string | undefined {
    return this.running ? this.#version : undefined;
  }

  /** Same destinations as the active launch, including its private home. */
  get fileBinds(): readonly { path: string; local: string }[] {
    const config = this.#snapshot?.config ?? this.#config;
    return [
      { path: config.home, local: this.#paths.home },
      ...[...config.shared, ...config.readonly, ...config.mounts].map((
        path,
      ) => ({
        path,
        local: path,
      })),
    ];
  }

  get runningContainerID(): string | undefined {
    return this.running ? this.#snapshot?.id : undefined;
  }

  /** Verified host bind paths for the currently running container launch. */
  get activeMounts(): readonly string[] | undefined {
    if (!this.running || !this.#snapshot) return undefined;
    const { mounts, shared, readonly } = this.#snapshot.config;
    return [...mounts, ...shared, ...readonly];
  }

  get network(): DockerConfig["network"] {
    return (this.#snapshot?.config ?? this.#config).network;
  }

  async templateUpdate(
    templates: readonly LoadedContainerTemplate[],
    overrides?: readonly PathOverride[],
    signal?: AbortSignal,
  ): Promise<TemplateUpdate | undefined> {
    return await templateUpdate(
      await loadSnapshot(this.#config),
      templates,
      this.#ports.signing?.wrapperVersion,
      overrides,
      (id, image) => this.#imageDrift.drifted(id, image, signal),
    );
  }

  /** Reuse the exact ownership, registration and signing checks used by Start/Stop. */
  async applyTemplate(
    config: DockerConfig,
    signal: AbortSignal,
    activeSessions: (signal: AbortSignal) => Promise<number>,
  ): Promise<void> {
    const snapshot = await loadSnapshot(this.#config);
    if (!snapshot) throw new NeedsRecovery("No recorded container launch");
    const container = await this.#findContainer(snapshot, signal);
    if (container) await this.#identity(container, snapshot);
    const running = container?.State.Status === "running" &&
      container.State.Running;
    if (running) {
      await this.#verifyRunningLaunch(snapshot, container, signal);
      await this.#verifyRegistration(snapshot, signal);
      await requireIdle(activeSessions, signal);
    } else if (container && !exited(container)) {
      throw new NeedsRecovery("Container state is not safely stopped");
    }
    // Preflight the new release and mount recipe before interrupting the old one.
    const prepared = await this.#prepareLaunch(config, signal).catch(
      (error) => {
        signal.throwIfAborted();
        throw new OperationFailure(
          "rejected",
          "container-template-invalid",
          error,
          {
            reason: this.#redact(message(error)),
          },
        );
      },
    );
    const watched = !!this.#watch;
    await this.#unwatch();
    try {
      const current = await loadSnapshot(this.#config);
      if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
        throw new OperationFailure("rejected", "container-busy", undefined, {
          reason:
            "The container changed while preparing the template. Try again.",
        });
      }
      if (running) await requireIdle(activeSessions, signal);
    } catch (error) {
      if (watched && !signal.aborted) this.watch(signal);
      throw error;
    }
    signal.throwIfAborted();
    this.#ports.status?.("stopping");
    try {
      await this.stop();
      if (running) await this.#command(["stop", "-t", "10", container.Id]);
      await this.#save({ ...snapshot, stopped: true });
      await removeFile(this.#paths.serviceFile);
      // Never force or remove volumes. An externally restarted ID is not replaced.
      if (container) await this.#command(["rm", container.Id]);
      this.#ports.status?.("starting");
      const started = await this.#launch(config, signal, prepared);
      await this.#admit(started, signal, "launch");
    } catch (error) {
      this.#statusFailure(error, signal);
      throw error;
    }
  }

  terminalArgv(
    directory: string,
    term: string,
  ): readonly [string, ...string[]] {
    return [
      "podman",
      "exec",
      "-it",
      "-w",
      directory,
      "-e",
      `TERM=${term}`,
      this.#name,
      "bash",
      "-l",
    ];
  }

  externalStatus(
    argv: readonly string[],
    signal: AbortSignal,
  ): ReturnType<PodmanRunner> {
    const id = this.runningContainerID;
    if (!id) return Promise.resolve({ code: 125, stdout: "", stderr: "" });
    return this.#run([
      "exec",
      "-w",
      this.#config.home,
      id,
      ...argv,
    ], { signal });
  }

  externalSignIn(argv: readonly string[]): SignInTerminalLaunch | undefined {
    const id = this.runningContainerID;
    if (!id) return;
    return containerSignIn(
      this.#run,
      id,
      this.#config.home,
      this.#signIns,
      () => this.runningContainerID === id,
      argv,
    );
  }

  async start(
    signal: AbortSignal,
    explicit = false,
    attachOnly = false,
  ): Promise<void> {
    this.#ports.status?.("starting");
    try {
      await this.#prepareControl();
      await this.#activate(signal, explicit, attachOnly);
    } catch (error) {
      this.#statusFailure(error, signal);
      throw error;
    }
  }

  async #prepareControl(): Promise<void> {
    const paths = this.#paths;
    await Deno.mkdir(paths.control, { mode: 0o700, recursive: true });
    if (!(await Deno.lstat(paths.control)).isDirectory) {
      throw new NeedsRecovery(
        "Docker instance control path must be a directory, not a link",
      );
    }
    await Deno.chmod(paths.control, 0o700);
    await removeFile(paths.activeServiceFile);
  }

  watch(lifetime?: AbortSignal): void {
    if (!this.running || this.#watch) return;
    const abort = new AbortController();
    const signal = lifetime
      ? AbortSignal.any([lifetime, abort.signal])
      : abort.signal;
    this.#watch = { abort, done: this.#restartLoop(signal) };
  }

  async stop(): Promise<void> {
    this.#port = undefined;
    await this.#unwatch();
    this.#port = undefined;
    await Promise.allSettled(
      [...this.#signIns].map((launch) => launch.close?.()),
    );
    await removeFile(this.#paths.activeServiceFile);
    await this.#closeSigning();
    await this.#closeTargets();
  }

  async #closeSigning() {
    const lease = this.#signing;
    this.#signing = undefined;
    await lease?.close();
  }

  async #closeTargets() {
    const lease = this.#targets;
    this.#targets = undefined;
    await lease?.close();
  }

  async #attachTargets() {
    const targets = this.#ports.targets;
    if (!targets) return;
    await this.#closeTargets();
    try {
      this.#targets = await targets.open({
        home: this.#paths.home,
        control: this.#paths.control,
      });
    } catch (error) {
      this.#warn(error);
    }
  }

  async #attachSigning(snapshot: LaunchSnapshot) {
    const signing = this.#ports.signing;
    if (!signing) return;
    await this.#closeSigning();
    try {
      const { mounts, shared, readonly } = snapshot.config;
      this.#signing = await signing.open({
        home: this.#paths.home,
        mounts: [...mounts, ...shared, ...readonly],
      });
    } catch (error) {
      this.#warn(error);
    }
  }

  async #unwatch(): Promise<void> {
    const watcher = this.#watch;
    this.#watch = undefined;
    watcher?.abort.abort();
    await watcher?.done;
  }

  async halt(signal: AbortSignal): Promise<void> {
    this.#ports.status?.("stopping");
    try {
      await this.stop();
      const snapshot = await loadSnapshot(this.#config);
      const container = await this.#findContainer(snapshot, signal);
      if (!snapshot) throw new NeedsRecovery("No recorded container launch");
      if (container) await this.#identity(container, snapshot);
      signal.throwIfAborted();
      if (container?.State.Status === "running" && container.State.Running) {
        await this.#verifyRunningLaunch(snapshot, container, signal);
        await this.#verifyRegistration(snapshot, signal);
        signal.throwIfAborted();
        await this.#command(["stop", "-t", "10", container.Id]);
      } else if (container && !exited(container)) {
        throw new NeedsRecovery("Cannot confirm the container is stopped");
      }
      await saveSnapshot({ ...snapshot, stopped: true });
      await removeFile(this.#paths.serviceFile);
      this.#ports.status?.("stopped");
    } catch (error) {
      this.#statusFailure(error, signal);
      throw error;
    }
  }

  async #restartLoop(signal: AbortSignal): Promise<void> {
    const sleep = this.#ports.sleep ??
      ((ms, signal) => delay(ms, undefined, { signal }));
    while (!signal.aborted) {
      const id = this.#snapshot!.id!;
      try {
        const result = await this.#run(["wait", id], { signal });
        signal.throwIfAborted();
        const container = await this.#inspect(id, signal);
        signal.throwIfAborted();
        if (container && container.Id !== id) {
          throw new NeedsRecovery("Watcher could not verify its container ID");
        }
        // A completed wait retires the old place even if an external restart
        // has already started the same ID. Activation re-verifies that live
        // container without stopping it.
        if (!observedContainerExit(container, result)) {
          if (!container) {
            throw new NeedsRecovery(
              "Container disappeared without a confirmed exit",
            );
          }
          await sleep(1000, signal);
          continue;
        }
      } catch (error) {
        if (signal.aborted) return;
        this.#warn(error);
        if (error instanceof NeedsRecovery) {
          this.#port = undefined;
          this.#statusFailure(error, signal);
          return;
        }
        await sleep(1000, signal).catch(() => {});
        continue;
      }
      signal.throwIfAborted();
      this.#port = undefined;
      this.#ports.status?.("restarting");
      this.#warn(new Error(`${this.#name} exited; restarting`));
      for (
        let backoff = 1000;
        !signal.aborted;
        backoff = Math.min(backoff * 2, 30_000)
      ) {
        try {
          await removeFile(this.#paths.activeServiceFile);
          await sleep(backoff, signal);
          await this.#activate(signal, false);
          if (!this.running) return;
          break;
        } catch (error) {
          if (signal.aborted) return;
          this.#statusFailure(error, signal);
          this.#warn(error);
          if (error instanceof NeedsRecovery) return;
        }
      }
    }
  }

  #statusFailure(error: unknown, signal: AbortSignal): void {
    if (!signal.aborted && !(error instanceof VerificationUnavailable)) {
      this.#ports.status?.(
        error instanceof NeedsRecovery ? "needs-recovery" : "error",
        error,
      );
    }
  }

  async #activate(
    signal: AbortSignal,
    explicit: boolean,
    attachOnly = false,
  ): Promise<void> {
    signal.throwIfAborted();
    const snapshot = this.#snapshot = await loadSnapshot(this.#config);
    const cfg = snapshot?.config ?? this.#config;
    const container = await this.#findContainer(snapshot, signal, attachOnly);
    if (container) {
      await this.#identity(container, snapshot);
      if (container.State.Status === "running" && container.State.Running) {
        await this.#verifyRunningLaunch(snapshot!, container, signal);
        await this.#admit(snapshot!, signal, "reattach");
        return;
      }
      if (!exited(container)) {
        throw new NeedsRecovery("Container state is not safely stopped");
      }
    }
    if (attachOnly || snapshot?.stopped && !explicit) {
      this.#ports.status?.("stopped");
      return;
    }
    if (container) {
      if (await this.#matches(snapshot!, container)) {
        await this.#writeControls(snapshot!);
        await removeFile(this.#paths.serviceFile);
        signal.throwIfAborted();
        await this.#save({ ...snapshot!, stopped: false });
        await this.#command(["start", container.Id]);
        const started = await readOpenCodePublication(
          this.#run,
          snapshot!,
          container.Id,
        );
        await this.#save(started);
        await this.#admit(started, signal, "reuse");
        return;
      }
      // No --force: if the stopped container was started concurrently,
      // Podman refuses removal. The same-name run never replaces a live ID.
      await this.#command(["rm", container.Id]);
    }
    // A legacy container can keep its old recipe through Podman Start. If
    // there is no reusable ID, materialize a current recipe, not old mounts.
    const launch = snapshot?.legacy
      ? {
        ...cfg,
        gitConfig: mergeGitConfig(
          cfg.home,
          cfg.git_config,
        ),
      }
      : snapshot
      ? cfg
      : await (this.#ports.initialConfig?.() ?? cfg);
    const started = await this.#launch(launch, signal);
    await this.#admit(started, signal, "launch");
  }

  async #inspect(
    id: string,
    signal: AbortSignal,
    attachOnly = false,
  ): Promise<ContainerInspection | undefined> {
    if (!await this.#exists("container", id, signal, attachOnly)) {
      return undefined;
    }
    const args = ["container", "inspect", id] as const;
    const output = attachOnly
      ? (await this.#verifyContainerRead(args, signal)).stdout
      : await this.#command(args, { signal });
    signal.throwIfAborted();
    try {
      const [container] = parseJson(output) as ContainerInspection[];
      if (!validContainerID(container?.Id)) throw new Error();
      return container;
    } catch {
      if (attachOnly) {
        throw new VerificationUnavailable(
          "Podman container inspect returned no valid container ID",
        );
      }
      throw new NeedsRecovery("Cannot verify the inspected container ID");
    }
  }

  async #findContainer(
    snapshot: LaunchSnapshot | undefined,
    signal: AbortSignal,
    attachOnly = false,
  ): Promise<ContainerInspection | undefined> {
    const container = await this.#inspect(this.#name, signal, attachOnly);
    if (
      !container && snapshot?.id &&
      await this.#exists("container", snapshot.id, signal, attachOnly)
    ) {
      throw new NeedsRecovery(
        "Recorded container exists under a different name",
      );
    }
    return container;
  }

  async #identity(
    container: ContainerInspection,
    snapshot?: LaunchSnapshot,
  ): Promise<void> {
    const cfg = snapshot?.config ?? this.#config;
    const labels = container.Config?.Labels;
    if (
      labels?.["otk.instance"] !== cfg.instance ||
      labels?.["otk.data"] !== cfg.data
    ) {
      throw new NeedsRecovery(
        "Container does not have both matching OTK labels",
      );
    }
    if (labels["otk.install"] !== this.#config.install) {
      throw new NeedsRecovery(
        "Container belongs to a different OTK installation",
      );
    }
    if (container.Id !== snapshot?.id) {
      throw new NeedsRecovery(
        "Container ID does not match the recorded launch",
      );
    }
    const mount = container.Mounts?.find((m) => m.Destination === cfg.home);
    const home = await Deno.lstat(this.#paths.home).catch(() => undefined);
    if (
      !home?.isDirectory || mount?.Type !== "bind" || !mount.RW ||
      mount.Source !== await Deno.realPath(this.#paths.home)
    ) {
      throw new NeedsRecovery(
        "Container does not bind the recorded private home",
      );
    }
  }

  async #matches(
    snapshot: LaunchSnapshot,
    container: ContainerInspection,
  ): Promise<boolean> {
    const env = container.Config?.Env;
    return container.Config?.Labels?.["otk.launch"] ===
        await launchFingerprint(snapshot) &&
      env?.includes(`OPENCODE_PASSWORD=${snapshot.password}`) &&
      env.includes(
        `OTK_OPENCODE_SERVER=${openCodeRouteURL(snapshot, "instance")}`,
      );
  }

  async #verifyRunningLaunch(
    snapshot: LaunchSnapshot,
    container: ContainerInspection,
    signal: AbortSignal,
  ): Promise<void> {
    if (!await this.#matches(snapshot, container)) {
      throw new NeedsRecovery(
        "Running container does not match its recorded launch",
      );
    }
    if (
      (await readOpenCodePublication(
        this.#run,
        snapshot,
        container.Id,
        { signal, redact: (text) => this.#redact(text) },
      ))
        .port !==
        snapshot.port
    ) {
      throw new NeedsRecovery(
        "Published port does not match the recorded launch",
      );
    }
  }

  async #verifyRegistration(snapshot: LaunchSnapshot, signal: AbortSignal) {
    try {
      return await this.#register(snapshot, signal, true);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RegistrationMismatch) {
        throw new NeedsRecovery(error.message, { cause: error });
      }
      throw error;
    }
  }

  async #save(snapshot: LaunchSnapshot) {
    await saveSnapshot(snapshot);
    this.#snapshot = snapshot;
  }

  async #writeControls(snapshot: LaunchSnapshot): Promise<void> {
    const cfg = snapshot.config;
    const home = cfg.home;
    await writePrivate(this.#paths.cli, cliWrapper, 0o700);
    await writePrivate(
      this.#paths.env,
      [
        ...(snapshot.legacy
          ? legacySigningEnvironment(
            cfg.env,
            snapshot.legacy.schema === 2 && snapshot.legacy.compatibility,
          )
          : [...cfg.env, ...renderGitConfigEnv(cfg.gitConfig)]),
        `HOME=${home}`,
        `OPENCODE_PASSWORD=${snapshot.password}`,
        `OTK_OPENCODE_SERVER=${openCodeRouteURL(snapshot, "instance")}`,
        `OPENCODE_DB=${join(home, nativeDb)}`,
        ...(cfg.env.some((entry) => entry.startsWith("TMPDIR="))
          ? []
          : [`TMPDIR=${join(home, nativeTmp)}`]),
        ...(cfg.opencode_config
          ? [`OPENCODE_CONFIG=${cfg.opencode_config}`]
          : []),
      ].join("\n") + "\n",
    );
  }

  #register(snapshot: LaunchSnapshot, signal: AbortSignal, verify = false) {
    return register(
      this.#paths.serviceFile,
      openCodeRouteURL(snapshot, "host"),
      snapshot.password,
      snapshot.config.opencode?.version,
      signal,
      this.#ports.readyTimeout ?? (verify ? 5_000 : 60_000),
      this.#ports.fetcher ?? fetch,
      verify,
      (text) => this.#redact(text),
    );
  }

  async #checkReady(
    snapshot: LaunchSnapshot,
    signal: AbortSignal,
    logID?: string,
  ) {
    try {
      return await this.#register(snapshot, signal);
    } catch (error) {
      if (!logID) {
        signal.throwIfAborted();
        throw new NeedsRecovery(this.#redact(message(error)));
      }
      if (signal.aborted) throw error;
      const logs = await this.#run(["logs", "--tail", "30", logID]).catch(
        () => undefined,
      );
      const tail = logs?.code === 0
        ? `${logs.stdout}${logs.stderr}`.trim().slice(-8192)
        : "";
      throw new NeedsRecovery(
        this.#redact(
          `${message(error)}\nContainer log tail: ${tail || "unavailable"}`,
        ),
      );
    }
  }

  async #admit(
    snapshot: LaunchSnapshot,
    signal: AbortSignal,
    mode: "reattach" | "reuse" | "launch",
  ): Promise<void> {
    signal.throwIfAborted();
    // Restore the verified container's signing and target endpoints before probing OpenCode.
    await this.#attachSigning(snapshot);
    await this.#attachTargets();
    try {
      signal.throwIfAborted();
      const registration = mode === "reattach"
        ? await this.#verifyRegistration(snapshot, signal)
        : await this.#checkReady(
          snapshot,
          signal,
          mode === "launch" ? snapshot.id : undefined,
        );
      if (mode === "reattach" && snapshot.stopped) {
        await this.#save({ ...snapshot, stopped: false });
      }
      signal.throwIfAborted();
      const start = await this.#recordPlaceStart(snapshot, signal);
      await this.#ready(snapshot, registration, start);
    } catch (error) {
      // A recovery failure can leave the harness running without a later stop.
      await this.#closeSigning().catch((cleanup) => this.#warn(cleanup));
      await this.#closeTargets().catch((cleanup) => this.#warn(cleanup));
      throw error;
    }
  }

  async #recordPlaceStart(
    snapshot: LaunchSnapshot,
    signal: AbortSignal,
  ): Promise<ContainerStart | undefined> {
    const record = this.#ports.recordPlaceEpoch;
    if (!record) return;
    const id = snapshot.id!;
    let inspected: ContainerInspection | undefined;
    try {
      inspected = await this.#inspect(id, signal);
    } catch {
      signal.throwIfAborted();
    }
    if (inspected && (inspected.Id !== id || !inspected.State?.Running)) {
      throw new VerificationUnavailable("Container changed before admission");
    }
    const startedAt = inspected?.State?.StartedAt;
    let witness: string;
    if (typeof startedAt === "string" && Date.parse(startedAt) >= 0) {
      witness = startedAt;
    } else {
      this.#ports.log?.("warn", "Could not read the container start marker");
      witness = `unknown-${crypto.randomUUID()}`;
    }
    return {
      container: id,
      epoch: record(this.#config.instance, `${id}@${witness}`),
    };
  }

  async #ready(
    snapshot: LaunchSnapshot,
    registration: Registration,
    start?: ContainerStart,
  ): Promise<void> {
    // The stock adapter and the lazy digest worker only see a registration
    // after this process has verified ownership and authenticated the peer.
    await writePrivate(
      this.#paths.activeServiceFile,
      JSON.stringify(registration),
    );
    const cfg = snapshot.config;
    this.#version = registration.version;
    this.#port = snapshot.port;
    this.#ports.status?.("running", undefined, start);
    this.#ports.log?.(
      "info",
      `${this.#name} (${cfg.label}): image=${cfg.image} port=${snapshot.port} data=${cfg.data}; Log in: ${
        this.loginCommands.join("; ")
      }; Attach: podman exec -it ${this.#name} opencode`,
    );
  }

  async #prepareLaunch(
    cfg: DockerConfig,
    signal: AbortSignal,
  ): Promise<PreparedLaunch> {
    const paths = this.#paths;
    // A recorded template can still have legacy raw Git env, but no new launch can.
    validateContainerTemplate(templateOf(cfg), cfg.name);
    await validateMounts(cfg);
    const releases = isInjected(cfg)
      ? await (this.#ports.releases ?? ensureReleases)(cfg, signal)
      : undefined;
    const binds = [
      ...cfg.shared.map((path) => [path, "rw"] as const),
      ...cfg.readonly.map((path) => [path, "ro"] as const),
      ...cfg.mounts.map((path) => [path, "rw"] as const),
    ];
    // Podman otherwise creates missing mount points as container root on
    // the private home bind. Prepare them on every launch as the OTK user.
    const { dirs, files } = await prepareBindDestinations(binds);
    await preparePrivateHome(cfg.home, paths.home, [
      ...dirs,
      ...(cfg.opencode_config ? [dirname(cfg.opencode_config)] : []),
    ], files);
    return { binds, releases };
  }

  async #launch(
    cfg: DockerConfig,
    signal: AbortSignal,
    prepared?: PreparedLaunch,
  ): Promise<LaunchSnapshot> {
    const paths = this.#paths;
    const { binds, releases } = prepared ??
      await this.#prepareLaunch(cfg, signal);
    signal.throwIfAborted();
    const route = planOpenCodeRoute(cfg.network, this.#ports.choosePort);
    const { port, containerPort } = route;
    const password = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const snapshot: LaunchSnapshot = {
      config: cfg,
      port,
      containerPort,
      password,
      stopped: false,
      wrapperVersion: this.#ports.signing?.wrapperVersion,
    };
    const cidDir = await Deno.makeTempDir({
      dir: paths.control,
      prefix: "run-",
    });
    const cid = join(cidDir, "cid");
    try {
      await this.#save(snapshot);
      await removeFile(paths.serviceFile);
      // The explicit endpoint bypasses stock CLI service policy discovery.
      await this.#writeControls(snapshot);
      const home = cfg.home;
      const args = [
        "run",
        "-d",
        "--init",
        "--name",
        this.#name,
        "--hostname",
        this.#name,
        "--label",
        `otk.instance=${cfg.instance}`,
        "--label",
        `otk.data=${cfg.data}`,
        ...(cfg.install ? ["--label", `otk.install=${cfg.install}`] : []),
        "--label",
        `otk.launch=${await launchFingerprint(snapshot)}`,
        "--userns=keep-id",
        ...containerPidsLimitArgs(),
        cfg.network === "pasta"
          // Distinct from the host LAN address: host-bound services must route out.
          ? "--network=pasta:-a,10.0.2.15,-n,24,-g,10.0.2.2"
          : "--network=host",
        "--env-file",
        paths.env,
        "--cidfile",
        cid,
        "--workdir",
        cfg.mounts[0],
        ...openCodePublishArgs(snapshot),
      ];
      const mount = (source: string, dest: string, mode: "ro" | "rw") =>
        args.push("-v", `${source}:${dest}:${mode}`);
      mount(paths.home, home, "rw");
      for (const [path, mode] of binds) mount(path, path, mode);
      if (releases) mount(releases.opencode, nativeBinary, "ro");
      mount(paths.cli, cliBinary, "ro");
      if (this.#ports.signing) {
        const wrapper = join(paths.control, "otk-git-sign");
        await writePrivate(
          wrapper,
          this.#ports.signing.wrapper,
          0o700,
        );
        mount(wrapper, launchSigningProgram, "ro");
        if (this.#ports.signing.sshWrapper) {
          const sshWrapper = join(paths.control, "otk-ssh");
          await writePrivate(
            sshWrapper,
            this.#ports.signing.sshWrapper,
            0o700,
          );
          mount(sshWrapper, launchSshProgram, "ro");
        }
      }
      if (this.#ports.targets) {
        const wrapper = join(paths.control, "otk-target");
        await writePrivate(
          wrapper,
          this.#ports.targets.wrapper,
          0o700,
        );
        mount(wrapper, launchTargetsProgram, "ro");
        if (this.#ports.targets.adbWrapper) {
          const adbWrapper = join(paths.control, "otk-adb");
          await writePrivate(adbWrapper, this.#ports.targets.adbWrapper, 0o700);
          mount(adbWrapper, launchAdbProgram, "ro");
        }
      }
      if (releases?.claude) {
        mount(releases.claude, "/usr/local/bin/claude", "ro");
      }
      signal.throwIfAborted();
      // Private PID namespace (Podman's default), as proved against stock V2.
      const output = await this.#run([
        ...args,
        "--entrypoint",
        nativeBinary,
        cfg.image,
        ...route.args,
      ]);
      if (output.code !== 0) {
        const cause = this.#failed("run", output);
        if (output.code === 127 && !isInjected(cfg)) {
          throw new Error(
            `Bundled image must provide executable ${nativeBinary} (not a symlink from ${cliBinary}).`,
            { cause },
          );
        }
        throw cause;
      }
      const result = output.stdout.trim();
      if (!validContainerID(result)) {
        throw new Error("Podman run returned no container ID");
      }
      await this.#save({ ...snapshot, id: result });
      const started = await readOpenCodePublication(
        this.#run,
        this.#snapshot!,
        result,
      );
      if (started !== this.#snapshot) await this.#save(started);
      return started;
    } catch (error) {
      // A failed/aborted run may have created a container before printing an ID.
      if (!this.#snapshot?.id && await exists(cid)) {
        const id = (await Deno.readTextFile(cid)).trim();
        if (validContainerID(id)) await this.#save({ ...snapshot, id });
      }
      throw error;
    } finally {
      await removeFile(cid);
      await Deno.remove(cidDir);
    }
  }

  async #exists(
    type: "container",
    id: string,
    signal: AbortSignal,
    attachOnly = false,
  ): Promise<boolean> {
    const args = [type, "exists", id] as const;
    const result = attachOnly
      ? await this.#verifyContainerRead(args, signal)
      : await this.#run(args, { signal });
    signal.throwIfAborted();
    if (result.code === 0 || result.code === 1) return result.code === 0;
    throw this.#failed(`${type} exists`, result);
  }

  #verifyContainerRead(
    args: readonly ["container", "exists" | "inspect", string],
    signal: AbortSignal,
  ) {
    return verifyPodmanRead(
      `container ${args[1]}`,
      () => this.#run(args, { signal }),
      { signal, redact: (text) => this.#redact(text) },
      args[1] === "exists",
    );
  }

  async #command(
    args: readonly string[],
    options?: Parameters<PodmanRunner>[1],
  ): Promise<string> {
    const result = await this.#run(args, options);
    if (result.code !== 0) throw this.#failed(args[0], result);
    return result.stdout.trim();
  }

  #failed(operation: string, result: { code: number; stderr: string }): Error {
    return new Error(
      this.#redact(
        `Podman ${operation} failed (${result.code}): ${
          result.stderr.trim().slice(-8192)
        }`,
      ),
    );
  }

  #redact(text: string): string {
    const password = this.#snapshot?.password;
    const values = (this.#snapshot?.config ?? this.#config).env.map((entry) =>
      entry.slice(entry.indexOf("=") + 1)
    ).filter(Boolean);
    if (password) values.push(password, btoa(`opencode:${password}`));
    if (!values.length) return text;
    const patterns = values.sort((a, b) => b.length - a.length).map((value) =>
      RegExp.escape(value)
    );
    return text.replace(new RegExp(patterns.join("|"), "g"), "[redacted]");
  }

  #warn(error: unknown): void {
    this.#ports.log?.("warn", this.#redact(message(error)));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function requireIdle(
  activeSessions: (signal: AbortSignal) => Promise<number>,
  signal: AbortSignal,
): Promise<void> {
  const count = await activeSessions(signal);
  signal.throwIfAborted();
  if (count) {
    throw new OperationFailure("rejected", "container-busy", undefined, {
      reason: `Busy: ${count} active ${count === 1 ? "session" : "sessions"}`,
    });
  }
}
