// SPDX-License-Identifier: LGPL-3.0-only
import type { PipeResult } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import { type CodexHandler, CodexPeer } from "./rpc.ts";
import { joined } from "./work.ts";

type LinkPorts = {
  /** The signal belongs to the child: aborting it ends the process. */
  pipe(signal: AbortSignal): Promise<PipeResult>;
  handler(connected: () => boolean): CodexHandler;
  initialize(peer: CodexPeer, signal: AbortSignal): Promise<void>;
  connected(): void;
  /** The connected child ended by itself. */
  exited(): void;
};

export function linkUnavailable(): AdapterFailure {
  return new AdapterFailure(
    "native.unavailable",
    "Codex is not running.",
    "unavailable",
  );
}

/** Owns the one app-server child. No caller's signal ever reaches it. */
export class CodexLink {
  readonly #life = new AbortController();
  #peer?: CodexPeer;
  #launching?: Promise<CodexPeer>;

  constructor(
    private readonly ports: LinkPorts,
    private readonly launchms = 90_000,
  ) {}

  get peer(): CodexPeer | undefined {
    return this.#peer;
  }

  /** The running child, starting one if there is none. */
  async ready(signal: AbortSignal): Promise<CodexPeer> {
    signal.throwIfAborted();
    if (this.#life.signal.aborted) throw linkUnavailable();
    if (this.#peer) return this.#peer;
    this.#launching ??= this.#launch().finally(() => {
      this.#launching = undefined;
    });
    return await joined(this.#launching, signal);
  }

  /** End the running child on purpose and start a new one. */
  async restart(signal: AbortSignal): Promise<void> {
    await this.#peer?.close();
    await this.ready(signal);
  }

  async stop(): Promise<void> {
    const peer = this.#peer;
    this.#peer = undefined;
    this.#life.abort();
    await Promise.all([peer?.close(), this.#launching?.catch(() => {})]);
  }

  async #launch(): Promise<CodexPeer> {
    const child = new AbortController();
    const alive = AbortSignal.any([child.signal, this.#life.signal]);
    let peer: CodexPeer | undefined;
    try {
      const run = await this.ports.pipe(alive);
      const started = peer = new CodexPeer(
        run.stdout,
        run.stdin,
        this.ports.handler(() => !alive.aborted),
      );
      alive.throwIfAborted();
      await this.ports.initialize(
        started,
        AbortSignal.any([alive, AbortSignal.timeout(this.launchms)]),
      );
      alive.throwIfAborted();
      const handshake = started.replies;
      this.#peer = started;
      void started.done.then(() => {
        child.abort();
        this.#ended(started, started.replies > handshake);
      });
      this.ports.connected();
      return started;
    } catch {
      child.abort();
      await peer?.close();
      throw linkUnavailable();
    }
  }

  #ended(peer: CodexPeer, served: boolean) {
    if (this.#peer !== peer) return;
    this.#peer = undefined;
    this.ports.exited();
    // A child that did nothing after its handshake would only fail again;
    // the next call starts another one.
    if (served) void this.ready(this.#life.signal).catch(() => {});
  }
}
