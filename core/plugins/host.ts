// SPDX-License-Identifier: LGPL-3.0-only
import { type PluginCatalog, type PluginEntry } from "./catalog.ts";
import { type PluginHook, type PluginSource } from "./manifest.ts";
import {
  type HostMessage,
  type SandboxedWorkerOptions,
  validateRpc,
  validWorkerMessage,
  type WorkerMessage,
  type WorkerOperation,
  workerPermissions,
} from "./rpc.ts";
import {
  sandboxNotice,
  sandboxProbe,
  type SandboxProbeResult,
  workerEntryDir,
  workerEntryURL,
} from "./sandbox-probe.ts";

export interface PluginClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(timer: number): void;
}
const processClock: PluginClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => Number(setTimeout(callback, ms)),
  clearTimeout: (timer) => clearTimeout(timer),
};
export type PluginWorker = Pick<
  Worker,
  "onmessage" | "onerror" | "onmessageerror" | "postMessage" | "terminate"
>;
export interface PluginAuthority {
  readonly source: PluginSource;
  readonly pluginId: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  /** Re-check immediately before any effect after an await. */
  current(): boolean;
}
export interface PluginStatus {
  source: PluginSource;
  pluginId: string;
  status: "starting" | "ready" | "degraded" | "failed";
  lastError?: string;
  retryAt?: number;
}
export interface PluginHostOptions {
  catalog: PluginCatalog;
  /** Implementations must honor authority.signal and fence effects with current(). */
  rpc(
    operation: WorkerOperation,
    args: unknown[],
    authority: PluginAuthority,
  ): unknown | Promise<unknown>;
  changed?(status: PluginStatus): void;
  diagnostic?(message: string): void;
  /** Re-seed opted-in sessions after every activation, including recovery. */
  reconcile?(authority: PluginAuthority): void | Promise<void>;
  clock?: PluginClock;
  workerFactory?(url: URL, options: SandboxedWorkerOptions): PluginWorker;
  probe?(statePath: string): Promise<SandboxProbeResult>;
}
interface SilenceDeadline {
  remaining: number;
  since: number;
  waiting: number;
  timer?: number;
}
interface PendingCall extends SilenceDeadline {
  resolve(): void;
  reject(error: Error): void;
}
interface Generation {
  id: number;
  active: boolean;
  worker: PluginWorker;
  authority: PluginAuthority;
  abort: AbortController;
  calls: Map<number, PendingCall>;
  rpcIDs: Set<number>;
  activation: SilenceDeadline;
  ready: boolean;
  heartbeat?: number;
  pongDeadline?: number;
  heartbeatID?: number;
  healthy?: number;
  deactivate?: () => void;
  started: number;
}
interface Slot {
  entry: PluginEntry;
  status: PluginStatus;
  stopped: boolean;
  failures: number;
  generation?: Generation;
  retry?: number;
  chains: Map<string, Promise<void>>;
}
export function restartDelay(failures: number): number {
  return Math.min(5000 * 2 ** Math.min(Math.max(0, failures), 6), 300_000);
}
export function redactDiagnostic(message: string): string {
  return message.replace(/[^\x20-\x7e]/g, " ")
    .replace(
      /(?:Bearer\s+|(?:token|secret|password|key)\s*[=:]\s*)\S+/gi,
      "[redacted]",
    )
    .replace(/(?:file:\/\/|\/)[^\s]+/g, "[path]").slice(0, 256);
}
function slotKey(source: PluginSource, id: string): string {
  return `${source}:${id}`;
}

/** One authority per Worker object. No plugin-claimed identity is ever consulted. */
export class PluginHost {
  readonly #slots = new Map<string, Slot>();
  readonly #work = new Set<Promise<unknown>>();
  readonly #clock: PluginClock;
  readonly diagnostics: string[] = [];
  #probe?: Promise<SandboxProbeResult>;
  #sequence = 0;
  #closed = false;
  #closing?: Promise<void>;
  constructor(readonly options: PluginHostOptions) {
    this.#clock = options.clock ?? processClock;
  }
  statuses(): PluginStatus[] {
    return [...this.#slots.values()].map((slot) => ({ ...slot.status }));
  }
  #track<T>(work: Promise<T>): Promise<T> {
    this.#work.add(work);
    work.then(() => this.#work.delete(work), () => this.#work.delete(work));
    return work;
  }
  #publish(
    slot: Slot,
    status: PluginStatus["status"],
    lastError?: string,
    retryAt?: number,
  ): void {
    slot.status = {
      source: slot.entry.source,
      pluginId: slot.entry.id,
      status,
      lastError,
      retryAt,
    };
    this.options.changed?.({ ...slot.status });
  }
  async start(entry: PluginEntry): Promise<void> {
    if (this.#closed) throw new Error("Plugin host is closed");
    const key = slotKey(entry.source, entry.id);
    if (this.#slots.has(key)) throw new Error("Plugin already started");
    const slot: Slot = {
      entry,
      stopped: false,
      failures: 0,
      chains: new Map(),
      status: { source: entry.source, pluginId: entry.id, status: "starting" },
    };
    this.#slots.set(key, slot);
    await this.#track(this.#launch(slot));
  }
  async #launch(slot: Slot): Promise<void> {
    if (this.#closed || slot.stopped) return;
    this.#publish(slot, "starting");
    try {
      if (slot.entry.source === "user") {
        this.#probe ??= (this.options.probe ?? sandboxProbe)(
          this.options.catalog.statePath,
        );
        const probe = await this.#probe;
        if (this.#closed || slot.stopped) return;
        if (!probe.allowed) {
          this.#publish(slot, "failed", sandboxNotice);
          return;
        }
      }
      // Re-read and verify live bytes against consent on EVERY restart.
      const installation = await this.options.catalog.prepare(slot.entry);
      if (this.#closed || slot.stopped) return;
      const worker = (this.options.workerFactory ?? ((url, options) =>
        new Worker(url, options)))(
          workerEntryURL,
          {
            type: "module",
            deno: {
              permissions: workerPermissions([
                workerEntryDir,
                installation.readRoot,
              ]),
            },
          },
        );
      const abort = new AbortController();
      const generation: Generation = {
        id: ++this.#sequence,
        active: true,
        worker,
        abort,
        calls: new Map(),
        rpcIDs: new Set(),
        activation: { remaining: 10_000, since: this.#clock.now(), waiting: 0 },
        ready: false,
        started: this.#clock.now(),
        authority: undefined!,
      };
      generation.authority = Object.freeze({
        source: installation.source,
        pluginId: installation.manifest.id,
        generation: generation.id,
        signal: abort.signal,
        current: () =>
          !this.#closed && !slot.stopped && generation.active &&
          slot.generation === generation,
      });
      slot.generation = generation;
      worker.onerror = (event) => {
        event.preventDefault();
        this.#fail(slot, generation, "Plugin Worker crashed");
      };
      worker.onmessageerror = () =>
        this.#fail(slot, generation, "Plugin Worker transport failed");
      worker.onmessage = ({ data }) => {
        if (data?.type === "deactivated") {
          generation.deactivate?.();
          return;
        }
        if (!generation.authority.current()) {
          return;
        }
        if (!validWorkerMessage(data)) {
          this.#fail(slot, generation, "Invalid Worker message");
          return;
        }
        this.#receive(slot, generation, data);
      };
      this.#armSilence(slot, generation, generation.activation);
      this.#post(generation, {
        type: "init",
        manifest: installation.manifest,
        source: installation.source,
        entry: installation.entry.href,
      });
    } catch {
      // Invalid/changed source is not transient, and must never be auto-approved.
      if (!this.#closed && !slot.stopped) {
        this.#publish(
          slot,
          "failed",
          "Plugin source or Worker could not be prepared; approval may have expired",
        );
      }
    }
  }
  #post(generation: Generation, message: HostMessage): void {
    generation.worker.postMessage(message);
  }
  #armSilence(
    slot: Slot,
    generation: Generation,
    deadline: SilenceDeadline,
  ): void {
    this.#clock.clearTimeout(deadline.timer!);
    deadline.timer = undefined;
    if (
      !generation.authority.current() || deadline.waiting > 0 ||
      generation.ready && deadline === generation.activation
    ) return;
    deadline.since = this.#clock.now();
    deadline.timer = this.#clock.setTimeout(
      () =>
        this.#fail(
          slot,
          generation,
          "Plugin Worker callback stopped responding",
        ),
      Math.max(0, deadline.remaining),
    );
  }
  #pauseSilence(deadline: SilenceDeadline): void {
    if (deadline.waiting++ > 0) return;
    if (deadline.timer !== undefined) {
      deadline.remaining -= this.#clock.now() - deadline.since;
      this.#clock.clearTimeout(deadline.timer);
      deadline.timer = undefined;
    }
  }
  #heartbeat(slot: Slot, generation: Generation): void {
    generation.heartbeat = this.#clock.setTimeout(() => {
      if (!generation.authority.current()) return;
      const id = ++this.#sequence;
      generation.heartbeatID = id;
      this.#post(generation, { type: "ping", id });
      generation.pongDeadline = this.#clock.setTimeout(
        () =>
          this.#fail(
            slot,
            generation,
            "Plugin Worker heartbeat stopped responding",
          ),
        10_000,
      );
    }, 30_000);
  }
  #receive(slot: Slot, generation: Generation, message: WorkerMessage): void {
    switch (message.type) {
      case "ready":
        if (generation.ready) {
          this.#fail(slot, generation, "Duplicate Worker activation");
          return;
        }
        generation.ready = true;
        this.#clock.clearTimeout(generation.activation.timer!);
        generation.activation.timer = undefined;
        generation.healthy = this.#clock.setTimeout(() => {
          slot.failures = 0;
        }, 60_000);
        this.#heartbeat(slot, generation);
        this.#publish(slot, "ready");
        if (this.options.reconcile) {
          this.#track(
            Promise.resolve().then(() => {
              if (generation.authority.current()) {
                return this.options.reconcile!(generation.authority);
              }
            }),
          ).catch(() =>
            this.#fail(slot, generation, "Plugin reconciliation failed")
          );
        }
        break;
      case "pong":
        if (message.id !== generation.heartbeatID) return;
        generation.heartbeatID = undefined;
        this.#clock.clearTimeout(generation.pongDeadline!);
        this.#heartbeat(slot, generation);
        break;
      case "done": {
        const call = generation.calls.get(message.id);
        generation.calls.delete(message.id);
        if (call) this.#clock.clearTimeout(call.timer!);
        if (message.ok) call?.resolve();
        else call?.reject(new Error("Plugin callback failed"));
        break;
      }
      case "rpc": {
        if (generation.rpcIDs.has(message.id)) {
          this.#fail(slot, generation, "Duplicate plugin RPC");
          return;
        }
        generation.rpcIDs.add(message.id);
        const deadline = message.callbackID === undefined
          ? generation.activation
          : generation.calls.get(message.callbackID);
        if (deadline) this.#pauseSilence(deadline);
        this.#track(this.#rpc(slot, generation, message, deadline)).catch(() =>
          this.#fail(slot, generation, "Plugin RPC transport failed")
        );
        break;
      }
      case "failure":
        this.#fail(slot, generation, "Plugin code failed");
        break;
    }
  }
  async #rpc(
    slot: Slot,
    generation: Generation,
    message: Extract<WorkerMessage, { type: "rpc" }>,
    deadline?: SilenceDeadline,
  ): Promise<void> {
    let value: unknown, ok = false;
    try {
      validateRpc(message.operation, message.args, slot.entry.manifest!);
      if (!generation.authority.current()) return;
      if (message.operation === "diagnostics.warn") {
        const text = redactDiagnostic(String(message.args[0]));
        this.diagnostics.push(text);
        if (this.diagnostics.length > 32) this.diagnostics.shift();
        this.options.diagnostic?.(
          `[${slot.entry.source}:${slot.entry.id}] ${text}`,
        );
      } else {value = await this.options.rpc(
          message.operation,
          message.args,
          generation.authority,
        );}
      ok = true;
    } catch {
      /* Never send host errors, file paths or data back into a sandbox. */
    } finally {
      generation.rpcIDs.delete(message.id);
      if (deadline) deadline.waiting--;
      if (generation.authority.current()) {
        this.#post(generation, { type: "reply", id: message.id, ok, value });
        if (
          deadline && (deadline === generation.activation ||
            generation.calls.get(message.callbackID!) === deadline)
        ) this.#armSilence(slot, generation, deadline);
      }
    }
  }
  dispatch(
    source: PluginSource,
    id: string,
    hook: PluginHook,
    payload: unknown,
    sessionID: string,
  ): Promise<void> {
    const slot = this.#slots.get(slotKey(source, id));
    const generation = slot?.generation;
    if (
      !slot || !generation?.authority.current() || !generation.ready ||
      !slot.entry.manifest?.hooks.includes(hook)
    ) return Promise.reject(new Error("Plugin is not ready"));
    const previous = slot.chains.get(sessionID) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => {
      if (!generation.authority.current()) {
        throw new Error("Plugin generation retired");
      }
      return new Promise<void>((resolve, reject) => {
        const id = ++this.#sequence;
        const call: PendingCall = {
          resolve,
          reject,
          remaining: 10_000,
          since: this.#clock.now(),
          waiting: 0,
        };
        generation.calls.set(id, call);
        this.#armSilence(slot, generation, call);
        this.#post(generation, { type: "event", id, hook, payload });
      });
    });
    slot.chains.set(sessionID, work);
    work.finally(() => {
      if (slot.chains.get(sessionID) === work) slot.chains.delete(sessionID);
    }).catch(() => {});
    return this.#track(work);
  }
  #revoke(generation: Generation): void {
    generation.active = false;
    generation.abort.abort();
    for (
      const timer of [
        generation.heartbeat,
        generation.pongDeadline,
        generation.activation.timer,
        generation.healthy,
      ]
    ) {
      if (timer !== undefined) this.#clock.clearTimeout(timer);
    }
    for (const call of generation.calls.values()) {
      this.#clock.clearTimeout(call.timer!);
      call.reject(new Error("Plugin generation retired"));
    }
    generation.calls.clear();
  }
  #fail(slot: Slot, generation: Generation, reason: string): void {
    if (!generation.authority.current()) return;
    this.#revoke(generation);
    generation.worker.terminate();
    slot.generation = undefined;
    const delay = restartDelay(slot.failures++);
    this.#publish(slot, "degraded", reason, this.#clock.now() + delay);
    slot.retry = this.#clock.setTimeout(() => {
      slot.retry = undefined;
      this.#track(this.#launch(slot)).catch(() => {});
    }, delay);
  }
  async #stop(slot: Slot): Promise<void> {
    slot.stopped = true;
    if (slot.retry !== undefined) this.#clock.clearTimeout(slot.retry);
    const generation = slot.generation;
    if (!generation) return;
    this.#revoke(generation);
    let timer: number | undefined;
    try {
      await new Promise<void>((resolve) => {
        generation.deactivate = resolve;
        timer = this.#clock.setTimeout(resolve, 2000);
        try {
          this.#post(generation, { type: "deactivate" });
        } catch {
          resolve();
        }
      });
    } finally {
      if (timer !== undefined) this.#clock.clearTimeout(timer);
      generation.deactivate = undefined;
      generation.worker.terminate();
      slot.generation = undefined;
    }
  }
  async stop(source: PluginSource, id: string): Promise<void> {
    const key = slotKey(source, id), slot = this.#slots.get(key);
    if (!slot) return;
    await this.#track(this.#stop(slot));
    this.#slots.delete(key);
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true; // Revoke sends synchronously, before any disposer runs.
    this.#closing = this.#close();
    return this.#closing;
  }
  async #close(): Promise<void> {
    await Promise.all(
      [...this.#slots.values()].map((slot) => this.#stop(slot)),
    );
    while (this.#work.size) await Promise.allSettled([...this.#work]);
    this.#slots.clear();
  }
}
