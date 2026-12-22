// SPDX-License-Identifier: LGPL-3.0-only
import type { PipeResult } from "@otk/contract";
import { AdapterFailure } from "./acp.ts";
import { type AcpHandler, AcpPeer } from "./rpc.ts";
import { joined } from "./work.ts";

type LinkPorts = {
  pipe(signal: AbortSignal): Promise<PipeResult>;
  handler(signal: AbortSignal): AcpHandler;
  initialize(peer: AcpPeer, signal: AbortSignal): Promise<void>;
  retireRuns(reason: string): void;
  disconnected(): void;
};

type ProcessEpoch = { controller: AbortController; peer?: AcpPeer };

export function linkUnavailable() {
  return new AdapterFailure(
    "native.unavailable",
    "ACP peer unavailable",
    "unavailable",
  );
}

/** Owns one live ACP process at a time, independently of the report stream. */
export class AgentLink {
  #epoch?: ProcessEpoch;
  #peer?: AcpPeer;
  #starting?: Promise<void>;
  #recycling?: Promise<void>;
  #stopped = false;

  constructor(private readonly ports: LinkPorts) {}

  get peer() {
    return this.#peer;
  }

  async ready(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.#recycling) await joined(this.#recycling, signal);
    if (!this.#peer) throw linkUnavailable();
    return this.#peer;
  }

  start(signal: AbortSignal) {
    return this.#starting = this.#launch(signal).finally(() =>
      this.#starting = undefined
    );
  }

  recycle(reason: string): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#recycling) return this.#recycling;
    const previous = this.#epoch;
    this.#peer = undefined;
    const work = Promise.withResolvers<void>();
    this.#recycling = work.promise;
    void this.#relaunch(previous, reason).then(() => {
      this.#recycling = undefined;
      work.resolve();
    }, (cause) => {
      this.#recycling = undefined;
      work.reject(cause);
    });
    return work.promise;
  }

  async #relaunch(previous: ProcessEpoch | undefined, reason: string) {
    this.ports.retireRuns(reason);
    if (previous) await this.#close(previous);
    for (let attempts = 0; attempts < 3 && !this.#stopped; attempts++) {
      try {
        await this.#launch();
        return;
      } catch {
        // A failed launch has already retired its own process.
      }
    }
    if (!this.#stopped) this.ports.disconnected();
  }

  async stop() {
    this.#stopped = true;
    this.#peer = undefined;
    const epoch = this.#epoch;
    await Promise.all([
      epoch && this.#close(epoch),
      this.#starting?.catch(() => {}),
      this.#recycling,
    ]);
  }

  async #launch(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.#stopped) throw linkUnavailable();
    const controller = new AbortController();
    const epoch: ProcessEpoch = this.#epoch = { controller };
    function cancelStart() {
      controller.abort(signal?.reason);
    }
    signal?.addEventListener("abort", cancelStart, { once: true });
    try {
      const run = await this.ports.pipe(controller.signal);
      const peer = epoch.peer = new AcpPeer(
        run.stdout,
        run.stdin,
        this.ports.handler(controller.signal),
      );
      controller.signal.throwIfAborted();
      let exited = false;
      void peer.done.then(async () => {
        exited = true;
        if (this.#peer !== peer) return;
        if (this.#recycling) await this.#recycling;
        if (this.#peer === peer) await this.recycle("process-exit");
      });
      await this.ports.initialize(peer, controller.signal);
      controller.signal.throwIfAborted();
      if (exited) throw linkUnavailable();
      this.#peer = peer;
    } catch (cause) {
      await this.#close(epoch);
      throw cause;
    } finally {
      signal?.removeEventListener("abort", cancelStart);
    }
  }

  async #close(epoch: ProcessEpoch) {
    epoch.controller.abort();
    await epoch.peer?.close();
    if (this.#epoch === epoch) this.#epoch = undefined;
  }
}
