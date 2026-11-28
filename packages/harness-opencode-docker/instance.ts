// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, isAbsolute, join, relative } from "@std/path";
import { setTimeout as delay } from "node:timers/promises";
import { type DockerConfig, validateMounts } from "./config.ts";
import { type PodmanRunner, runPodman } from "./podman.ts";
import { register, removeFile, writePrivate } from "./registration.ts";
import { ensureReleases, type ReleaseFiles } from "./releases.ts";

const nativeDb = ".local/share/opencode/opencode.db";
const nativeTmp = ".cache/opencode/tmp";
const nativeBinary = "/usr/local/lib/otk/opencode";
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
  db: string;
}

export function dockerPaths(config: DockerConfig): DockerPaths {
  const control = join(config.data, "otk");
  const home = join(config.data, "home");
  return {
    control,
    home,
    env: join(control, "env"),
    cli: join(control, "opencode-cli"),
    serviceFile: join(control, "service.json"),
    db: join(home, nativeDb),
  };
}

async function preparePrivateHome(
  home: string,
  privateHome: string,
  destinations: readonly string[],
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
}

export type DockerStatus = "starting" | "running" | "restarting" | "error";

export interface InstancePorts {
  runner?: PodmanRunner;
  fetcher?: typeof fetch;
  releases?: typeof ensureReleases;
  readyTimeout?: number;
  choosePort?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (level: "info" | "warn", message: string) => void;
  status?: (status: DockerStatus) => void;
}

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  try {
    return listener.addr.port;
  } finally {
    listener.close();
  }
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

const validID = (id: string) => /^[0-9a-f]{64}$/.test(id);
type Generation = { id?: string; password: string };

export class DockerInstance {
  readonly #config: DockerConfig;
  readonly #paths: DockerPaths;
  readonly #name: string;
  readonly #run: PodmanRunner;
  readonly #ports: InstancePorts;
  #releases?: ReleaseFiles;
  #generation?: Generation;
  #watch?: { abort: AbortController; done: Promise<void> };
  #port?: number;

  constructor(config: DockerConfig, ports: InstancePorts) {
    this.#config = config;
    this.#paths = dockerPaths(config);
    this.#name = `otk-oc-${config.instance}`;
    this.#run = ports.runner ?? runPodman;
    this.#ports = ports;
  }

  get loginCommands(): readonly string[] {
    if (this.#port === undefined) return [];
    const exec = `podman exec -it ${this.#name}`;
    return [
      `${exec} opencode auth login`,
      ...(this.#config.claude ? [`${exec} claude auth login --claudeai`] : []),
    ];
  }

  get running(): boolean {
    return this.#port !== undefined;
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

  async start(signal: AbortSignal): Promise<void> {
    this.#ports.status?.("starting");
    try {
      await this.#start(signal);
    } catch (error) {
      if (!signal.aborted) this.#ports.status?.("error");
      throw error;
    }
  }

  async #start(signal: AbortSignal): Promise<void> {
    const paths = this.#paths;
    await validateMounts(this.#config);
    await Deno.mkdir(paths.control, { mode: 0o700, recursive: true });
    if (!(await Deno.lstat(paths.control)).isDirectory) {
      throw new Error(
        "Docker instance control path must be a directory, not a link",
      );
    }
    await Deno.chmod(paths.control, 0o700);
    signal.throwIfAborted();
    this.#releases = await (this.#ports.releases ?? ensureReleases)(
      this.#config,
      signal,
    );
    await this.#launch(signal);
  }

  watch(): void {
    const abort = new AbortController();
    this.#watch = { abort, done: this.#restartLoop(abort.signal) };
  }

  async stop(): Promise<void> {
    const watcher = this.#watch;
    this.#watch = undefined;
    watcher?.abort.abort();
    try {
      await watcher?.done;
    } finally {
      await this.#release();
    }
  }

  async #restartLoop(signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    const sleep = this.#ports.sleep ??
      ((ms, signal) => delay(ms, undefined, { signal }));
    while (!signal.aborted) {
      const id = this.#generation?.id;
      if (id && this.#port !== undefined) {
        try {
          await this.#command(["wait", id], { signal });
        } catch (error) {
          if (signal.aborted) return;
          // --rm can win the race with wait. Never restart a still-running
          // generation just because the monitor command failed.
          try {
            if (await this.#running(id)) {
              this.#warn(error);
              await sleep(1000, signal).catch(() => {});
              continue;
            }
          } catch (inspection) {
            this.#warn(inspection);
            await sleep(1000, signal).catch(() => {});
            continue;
          }
        }
        if (signal.aborted) return;
        this.#port = undefined;
        this.#ports.status?.("restarting");
        this.#warn(new Error(`${this.#name} exited; restarting`));
      }
      try {
        await sleep(backoff, signal);
        signal.throwIfAborted();
        // Clear our known generation, and check name/labels again at launch.
        await this.#release();
        await this.#launch(signal);
        backoff = 1000;
      } catch (error) {
        if (signal.aborted) return;
        this.#ports.status?.("error");
        this.#warn(error);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  async #launch(signal: AbortSignal): Promise<void> {
    const cfg = this.#config, paths = this.#paths;
    signal.throwIfAborted();
    const binds = [
      ...cfg.shared.map((path) => [path, "rw"] as const),
      ...cfg.readonly.map((path) => [path, "ro"] as const),
      ...cfg.mounts.map((path) => [path, "rw"] as const),
    ];
    // Podman otherwise creates missing mount points as container root on
    // the private home bind. Prepare them on every launch as the OTK user.
    await preparePrivateHome(cfg.home, paths.home, [
      ...binds.map(([path]) => path),
      ...(cfg.opencode_config ? [dirname(cfg.opencode_config)] : []),
    ]);
    signal.throwIfAborted();
    if (await this.#exists("container", this.#name)) {
      const output = await this.#command([
        "container",
        "inspect",
        "--format",
        "{{.Id}}\n{{json .Config.Labels}}",
        this.#name,
      ]);
      const [id, json] = output.split("\n");
      const labels = JSON.parse(json);
      if (
        !validID(id) || labels?.["otk.instance"] !== cfg.instance ||
        labels?.["otk.data"] !== cfg.data
      ) {
        throw new Error(
          `Podman container ${this.#name} exists without both matching OTK labels; refusing to remove it`,
        );
      }
      await this.#retire(id, "rm");
    }
    signal.throwIfAborted();
    const port = (this.#ports.choosePort ?? freePort)();
    const url = `http://127.0.0.1:${port}`;
    const password = crypto.getRandomValues(new Uint8Array(32)).toHex();
    const generation = this.#generation = { password } as Generation;
    const cidDir = await Deno.makeTempDir({
      dir: paths.control,
      prefix: "run-",
    });
    const cid = join(cidDir, "cid");
    try {
      await removeFile(paths.serviceFile);
      // The explicit endpoint bypasses stock CLI service policy discovery.
      await writePrivate(paths.cli, cliWrapper, 0o700);
      const home = cfg.home;
      await writePrivate(
        paths.env,
        [
          ...cfg.env,
          `HOME=${home}`,
          `OPENCODE_PASSWORD=${password}`,
          `OTK_OPENCODE_SERVER=${url}`,
          `OPENCODE_DB=${join(home, nativeDb)}`,
          ...(cfg.env.some((entry) => entry.startsWith("TMPDIR="))
            ? []
            : [`TMPDIR=${join(home, nativeTmp)}`]),
          ...(cfg.opencode_config
            ? [`OPENCODE_CONFIG=${cfg.opencode_config}`]
            : []),
        ].join("\n") + "\n",
      );
      const args = [
        "run",
        "-d",
        "--rm",
        "--init",
        "--name",
        this.#name,
        "--hostname",
        this.#name,
        "--label",
        `otk.instance=${cfg.instance}`,
        "--label",
        `otk.data=${cfg.data}`,
        "--userns=keep-id",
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
        ...(cfg.network === "pasta" ? ["-p", `127.0.0.1:${port}:${port}`] : []),
      ];
      const mount = (source: string, dest: string, mode: "ro" | "rw") =>
        args.push("-v", `${source}:${dest}:${mode}`);
      mount(paths.home, home, "rw");
      for (const [path, mode] of binds) mount(path, path, mode);
      mount(this.#releases!.opencode, nativeBinary, "ro");
      mount(paths.cli, "/usr/local/bin/opencode", "ro");
      if (this.#releases!.claude) {
        mount(this.#releases!.claude, "/usr/local/bin/claude", "ro");
      }
      signal.throwIfAborted();
      // Private PID namespace (Podman's default), as proved against stock V2.
      const result = await this.#command([
        ...args,
        "--entrypoint",
        nativeBinary,
        cfg.image,
        "serve",
        "--hostname",
        cfg.network === "host" ? "127.0.0.1" : "0.0.0.0",
        "--port",
        String(port),
      ]);
      if (!validID(result)) {
        throw new Error("Podman run returned no container ID");
      }
      generation.id = result;
      try {
        await register(
          paths.serviceFile,
          url,
          password,
          signal,
          this.#ports.readyTimeout ?? 60_000,
          this.#ports.fetcher ?? fetch,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        const logs = await this.#run(["logs", "--tail", "30", result]).catch(
          () => undefined,
        );
        const tail = logs?.code === 0
          ? `${logs.stdout}${logs.stderr}`.trim().slice(-8192)
          : "";
        throw new Error(
          this.#redact(
            `${message(error)}\nContainer log tail: ${tail || "unavailable"}`,
          ),
        );
      }
      this.#port = port;
      this.#ports.status?.("running");
      this.#ports.log?.(
        "info",
        `${this.#name} (${cfg.label}): image=${cfg.image} port=${port} data=${cfg.data}; Log in: ${
          this.loginCommands.join("; ")
        }; Attach: podman exec -it ${this.#name} opencode`,
      );
    } catch (error) {
      // A failed/aborted run may have created a container before printing an ID.
      if (!generation.id && await exists(cid)) {
        const id = (await Deno.readTextFile(cid)).trim();
        if (validID(id)) generation.id = id;
      }
      try {
        await this.#release();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          `${this.#name} startup and cleanup failed`,
        );
      }
      throw error;
    } finally {
      await removeFile(cid);
      await Deno.remove(cidDir);
    }
  }

  async #release(): Promise<void> {
    const generation = this.#generation;
    if (!generation) return;
    this.#port = undefined;
    try {
      if (generation.id) {
        await this.#retire(generation.id, "stop");
        generation.id = undefined;
      }
    } finally {
      await removeFile(this.#paths.serviceFile);
      await removeFile(this.#paths.env);
      await removeFile(this.#paths.cli);
    }
    this.#generation = undefined;
  }

  async #retire(id: string, operation: "stop" | "rm"): Promise<void> {
    // Use the owned ID, not the reusable name. --ignore does not cover an ID
    // that --rm has already removed; only confirmed absence makes this OK.
    const args = operation === "stop"
      ? ["stop", "-t", "10", "--ignore", id]
      : ["rm", "--force", "--ignore", id];
    const result = await this.#run(args);
    if (result.code !== 0 && await this.#exists("container", id)) {
      throw this.#failed(operation, result);
    }
  }

  async #running(id: string): Promise<boolean> {
    if (!await this.#exists("container", id)) return false;
    return await this.#command([
      "container",
      "inspect",
      "--format",
      "{{.State.Running}}",
      id,
    ]) === "true";
  }

  async #exists(type: "container", id: string): Promise<boolean> {
    const result = await this.#run([type, "exists", id]);
    if (result.code === 0 || result.code === 1) return result.code === 0;
    throw this.#failed(`${type} exists`, result);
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
    const password = this.#generation?.password;
    const values = this.#config.env.map((entry) =>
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
