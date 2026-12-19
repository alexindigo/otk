// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, join } from "@std/path";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import type { SignInTerminal, SignInTerminalLaunch } from "@otk/protocol";
import { embeddedPtyBinary, resolvePtyBinary } from "./binary.ts";
import {
  type DaemonConnection,
  DaemonNotSentError,
  DaemonResponseError,
  PtyDaemon,
  readHandoff,
} from "./daemon.ts";
import { hasSystemd, shellEnvironment, shellProgram } from "./env.ts";
import type { ProcessInfo, Request, Response } from "./frames.ts";
import {
  terminalGroup,
  terminalInScope,
  terminalOwner,
  type TerminalScope,
} from "./ownership.ts";
import { TerminalTracking } from "./tracking.ts";

export class TerminalUnavailable extends Error {
  readonly code = "terminal-unavailable";
  constructor(cause?: unknown) {
    super("Terminal service unavailable", { cause });
  }
}
/** Only host operations proven not to have taken effect use this result. */
export class TerminalRejected extends Error {
  constructor(readonly code: string, cause?: unknown) {
    super(
      code === "not-found"
        ? "Terminal not found"
        : "Terminal operation rejected",
      { cause },
    );
  }
}
async function sendRequest(
  daemon: PtyDaemon,
  request: Request,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await daemon.request(request, signal);
  } catch (cause) {
    if (cause instanceof DaemonNotSentError) {
      throw new TerminalRejected("terminal-unavailable", cause);
    }
    throw cause;
  }
}
export interface TerminalHostOptions {
  statePath: string;
  dataDir: string | (() => string);
  environment: Readonly<Record<string, string>>;
  signal: AbortSignal;
  publishRows?: number;
  diagnostic?: (cause: unknown) => void;
}

export function signInTerminalGroup(instance: string, token: string): string {
  return `otk-sign-in:${JSON.stringify([instance, token])}`;
}

export type SignInExitOutcome =
  | { reason: "exited"; exitCode: number | null }
  | { reason: "disconnected" | "closed"; exitCode: null };

export interface SignInSession {
  readonly terminal: SignInTerminal;
  observe(
    signal: AbortSignal,
    onOutput?: (bytes: Uint8Array) => void,
  ): Promise<SignInExitOutcome>;
  write(text: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

interface SignInLease {
  terminal: SignInTerminal;
  daemon: PtyDaemon;
  current(): boolean;
  close?: SignInTerminalLaunch["close"];
}

/** One lazy daemon owner per server; application composition owns this lifetime. */
export class TerminalHost {
  #daemon?: PtyDaemon;
  #starting?: Promise<PtyDaemon>;
  #stop?: Promise<void>;
  #stopped = false;
  #gone = new Set<() => void>();
  #signIns = new Map<string, SignInLease>();
  #environment: Readonly<Record<string, string>>;
  readonly runtimeDir: string;
  readonly handoffFile: string;
  unavailable?: TerminalUnavailable;
  readonly tracking: TerminalTracking;
  private constructor(private options: TerminalHostOptions) {
    this.tracking = new TerminalTracking(
      options.diagnostic ??
        ((cause) => console.error("Terminal inventory refresh failed", cause)),
      options.publishRows,
    );
    this.#environment = Object.freeze({ ...options.environment });
    this.runtimeDir = join(options.statePath, "terminals", "pty");
    this.handoffFile = join(options.statePath, "terminals", "handoff.json");
  }
  static async start(options: TerminalHostOptions): Promise<TerminalHost> {
    const host = new TerminalHost(options);
    try {
      if (await readHandoff(host)) await host.daemon();
    } catch (cause) {
      host.unavailable = new TerminalUnavailable(cause);
    }
    return host;
  }
  onGone(listener: () => void): () => void {
    this.#gone.add(listener);
    return () => this.#gone.delete(listener);
  }
  daemon(): Promise<PtyDaemon> {
    if (this.#stopped) return Promise.reject(new TerminalUnavailable());
    if (this.#daemon?.alive) return Promise.resolve(this.#daemon);
    if (this.#starting) return this.#starting;
    const work = this.#startDaemon();
    this.#starting = work;
    void work.finally(() => {
      if (this.#starting === work) this.#starting = undefined;
    }).catch(() => {});
    return work;
  }
  async #startDaemon(): Promise<PtyDaemon> {
    try {
      const env = this.#environment;
      const binary = await resolvePtyBinary(
        typeof this.options.dataDir === "function"
          ? this.options.dataDir()
          : this.options.dataDir,
        embeddedPtyBinary(),
        env.OTK_PTY_BIN,
      );
      const daemon = await PtyDaemon.start({
        binary,
        runtimeDir: this.runtimeDir,
        handoffFile: this.handoffFile,
        environment: env,
        systemd: await hasSystemd(env),
        signal: this.options.signal,
      });
      this.#daemon = daemon;
      this.unavailable = undefined;
      void daemon.closed.then(() => {
        if (this.#daemon !== daemon) return;
        this.#daemon = undefined;
        this.tracking.clear();
        if (!this.#stopped) { for (const listener of this.#gone) listener(); }
      });
      await this.tracking.bind(daemon);
      return daemon;
    } catch (cause) {
      throw this.unavailable = new TerminalUnavailable(cause);
    }
  }
  async list(scope: TerminalScope): Promise<ProcessInfo[]> {
    const daemon = await this.daemon();
    if (this.#stopped) throw new TerminalUnavailable();
    const reply = await sendRequest(daemon, { op: "list", mode: "pty" });
    if (reply.type !== "processes") {
      throw new Error("Expected daemon process list");
    }
    return reply.processes.filter((terminal) =>
      terminalInScope(terminalOwner(terminal.group_id), scope)
    );
  }
  async create(
    sessionID: string,
    cwd: string,
    cols: number,
    rows: number,
  ): Promise<ProcessInfo> {
    return await (await this.prepareCreate(sessionID, cwd, cols, rows))();
  }
  async prepareCreate(
    sessionID: string,
    cwd: string,
    cols: number,
    rows: number,
    container?: { argv: readonly [string, ...string[]]; instance: string },
  ): Promise<() => Promise<ProcessInfo>> {
    if (!isAbsolute(cwd)) {
      throw new Error("Terminal working directory must be absolute");
    }
    const argv = container?.argv;
    const program = argv?.[0] ?? await shellProgram(this.#environment);
    const daemon = await this.daemon();
    if (this.#stopped) throw new TerminalUnavailable();
    const request = {
      op: "create_pty" as const,
      program,
      args: argv ? argv.slice(1) : ["-l"],
      cwd,
      cols,
      rows,
      env: shellEnvironment(this.#environment),
      group_id: terminalGroup({
        dir: cwd,
        session: sessionID,
        ...(container
          ? { target: "container", instance: container.instance }
          : { instance: "host" }),
      }),
      title: argv ? "Container shell" : program.split("/").at(-1) || "Shell",
    };
    return this.preparePty(daemon, request, true);
  }
  private preparePty(
    daemon: PtyDaemon,
    request: Extract<Request, { op: "create_pty" }>,
    track: boolean,
  ) {
    const { program } = request;
    return async () => {
      if (this.#stopped) throw new TerminalUnavailable();
      let reply;
      try {
        reply = await sendRequest(daemon, request);
      } catch (cause) {
        // Protocol 8 also reports errors after spawning (reader/actor setup).
        // Only openpty/spawn failures prove that no shell was started.
        // Unqualified shell names can collide with the daemon's thread setup
        // contexts ("failed to spawn terminal writer/reader/actor/child waiter").
        if (
          cause instanceof DaemonResponseError &&
          (cause.message.startsWith("failed to open PTY:") ||
            (cause.message.startsWith(`failed to spawn ${program}:`) &&
              !cause.message.startsWith("failed to spawn terminal ")))
        ) {
          throw new TerminalRejected("terminal-spawn-failed", cause);
        }
        throw cause;
      }
      if (reply.type !== "created") {
        throw new Error("Expected created terminal");
      }
      if (track) await this.tracking.changed();
      return reply.process;
    };
  }
  async prepareSignIn(
    instance: string,
    launch: SignInTerminalLaunch,
    current: () => boolean,
  ): Promise<() => Promise<SignInSession>> {
    const daemon = await this.daemon();
    const token = crypto.randomUUID();
    const [program, ...args] = launch.argv;
    if (!isAbsolute(launch.cwd)) throw new Error("Expected absolute home");
    const spawn = this.preparePty(daemon, {
      op: "create_pty",
      program,
      args,
      cwd: launch.cwd,
      cols: 80,
      rows: 24,
      env: shellEnvironment(this.#environment),
      group_id: signInTerminalGroup(instance, token),
      title: "Sign-in terminal",
    }, false);
    return async function openSignIn(this: TerminalHost) {
      if (!current()) throw new TerminalRejected("terminal-unavailable");
      let process: ProcessInfo;
      try {
        await launch.arm?.();
        if (!current() || this.#stopped) {
          throw new TerminalRejected("terminal-unavailable");
        }
        process = await spawn();
      } catch (cause) {
        await launch.close?.();
        throw cause;
      }
      const terminal = { id: String(process.id), instance, token };
      const lease = {
        terminal,
        daemon,
        current,
        close: launch.close,
      };
      this.#signIns.set(token, lease);
      if (!current() || this.#stopped) {
        await this.closeSignIn(terminal);
        throw new TerminalRejected("terminal-unavailable");
      }
      return this.signInSession(lease);
    }.bind(this);
  }
  signInGroup(terminal: SignInTerminal, daemon: unknown): string | undefined {
    const lease = this.#signIns.get(terminal.token);
    if (
      lease?.daemon === daemon && lease?.terminal.id === terminal.id &&
      lease.terminal.instance === terminal.instance && lease.current()
    ) return signInTerminalGroup(terminal.instance, terminal.token);
  }
  private signInSession(lease: SignInLease): SignInSession {
    const { terminal, daemon, current } = lease;
    const live = () =>
      this.#signIns.get(terminal.token) === lease && daemon.alive && current();
    let observed = false;
    let attachmentID: string | undefined;
    let cols = 80;
    let rows = 24;
    return {
      terminal,
      async observe(signal, onOutput) {
        if (observed) return { reason: "disconnected", exitCode: null };
        observed = true;
        if (signal.aborted) return { reason: "closed", exitCode: null };
        if (!live()) return { reason: "disconnected", exitCode: null };

        const observerID = `signin-exit-${crypto.randomUUID()}`;
        let conn: DaemonConnection | undefined;
        const release = () => {
          attachmentID = undefined;
          if (conn) daemon.release(conn);
        };
        try {
          conn = await daemon.subscribe({
            op: "subscribe",
            id: Number(terminal.id),
            offset: 0n,
            attachment_id: observerID,
            role: "observer",
            takeover: false,
          }, signal);
          signal.addEventListener("abort", release, { once: true });
          if (signal.aborted) return { reason: "closed", exitCode: null };
          const first = await conn.next();
          if (signal.aborted) return { reason: "closed", exitCode: null };
          if (first?.kind !== "json" || first.value.type !== "attached") {
            return { reason: "disconnected", exitCode: null };
          }
          const { lifecycle, pty } = first.value.process;
          if (pty) ({ cols, rows } = pty);
          if (lifecycle.status === "running") attachmentID = observerID;
          if (onOutput && first.value.replay_base64) {
            onOutput(decodeBase64(first.value.replay_base64));
          }
          if (lifecycle.status === "exited") {
            return { reason: "exited", exitCode: lifecycle.exit_code };
          }
          if (lifecycle.status === "failed") {
            return { reason: "disconnected", exitCode: null };
          }

          while (!signal.aborted) {
            const frame = await conn.next();
            if (signal.aborted) break;
            if (frame === null) {
              return { reason: "disconnected", exitCode: null };
            }
            if (frame.kind === "output") {
              onOutput?.(frame.bytes);
              continue;
            }
            switch (frame.value.type) {
              case "resized":
                ({ cols, rows } = frame.value);
                break;
              case "exited":
                return { reason: "exited", exitCode: frame.value.exit_code };
              case "error":
                return { reason: "disconnected", exitCode: null };
            }
          }
          return { reason: "closed", exitCode: null };
        } catch {
          if (signal.aborted) return { reason: "closed", exitCode: null };
          return { reason: "disconnected", exitCode: null };
        } finally {
          signal.removeEventListener("abort", release);
          release();
        }
      },
      async write(text, signal) {
        if (!attachmentID || !live()) {
          throw new TerminalRejected("terminal-unavailable");
        }
        await sendRequest(daemon, {
          op: "input",
          id: Number(terminal.id),
          attachment_id: attachmentID,
          cols,
          rows,
          data_base64: encodeBase64(text),
        }, signal);
      },
      close: () => this.closeSignIn(terminal),
    };
  }
  private async closeSignIn(terminal: SignInTerminal): Promise<void> {
    const lease = this.#signIns.get(terminal.token);
    if (lease?.terminal !== terminal) return;
    this.#signIns.delete(terminal.token);
    try {
      await lease.close?.();
    } finally {
      await this.closeSignInPty(lease);
    }
  }
  private async closeSignInPty(lease: SignInLease): Promise<void> {
    if (!lease.daemon.alive) return;
    try {
      await sendRequest(lease.daemon, {
        op: "terminate",
        id: Number(lease.terminal.id),
      });
    } catch (cause) {
      if (!(cause instanceof DaemonResponseError)) throw cause;
    }
  }
  async owned(
    scope: TerminalScope,
    sessionID: string,
    id: number,
  ): Promise<ProcessInfo | undefined> {
    const daemon = await this.daemon();
    const reply = await daemon.request({ op: "get", id });
    if (reply.type !== "process") return;
    const owner = terminalOwner(reply.process.group_id);
    if (owner?.session === sessionID && terminalInScope(owner, scope)) {
      return reply.process;
    }
  }
  async close(scope: TerminalScope, id: number): Promise<void> {
    const daemon = await this.daemon();
    let reply;
    try {
      reply = await sendRequest(daemon, { op: "get", id });
    } catch (cause) {
      if (cause instanceof TerminalRejected) throw cause;
      if (
        cause instanceof DaemonResponseError &&
        cause.message === `process ${id} not found`
      ) throw new TerminalRejected("not-found", cause);
      // This is a preparatory read: no terminate request has entered transport.
      throw new TerminalUnavailable(cause);
    }
    if (
      reply.type !== "process" ||
      !terminalInScope(terminalOwner(reply.process.group_id), scope)
    ) {
      throw new TerminalRejected("not-found");
    }
    try {
      await sendRequest(daemon, { op: "terminate", id });
    } catch (cause) {
      if (
        cause instanceof DaemonResponseError &&
        cause.message === `process ${id} not found`
      ) throw new TerminalRejected("not-found", cause);
      throw cause;
    }
    await this.tracking.changed();
  }
  stop(): Promise<void> {
    this.#stopped = true;
    return this.#stop ??= (async () => {
      await Promise.allSettled(
        [...this.#signIns.values()].map((lease) =>
          this.closeSignIn(lease.terminal)
        ),
      );
      await this.tracking.stop();
      try {
        await this.#starting;
      } catch { /* Failed acquisition has no owner to hand off. */ }
      if (this.#daemon?.alive) await this.#daemon.handoff();
      this.#gone.clear();
    })();
  }
}
