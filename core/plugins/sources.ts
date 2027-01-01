// SPDX-License-Identifier: LGPL-3.0-only
import {
  isSessionID,
  type PluginCatalogSnapshot,
  type PluginsFrame,
  type ServerFrame,
  type ViewLease,
} from "@otk/protocol";
import type { FrameSource } from "../ws/connections.ts";

/** Event-only invalidation; reconnect reconciliation belongs to each client. */
export class PluginDataSource implements FrameSource {
  readonly #listeners = new Set<(frame: ServerFrame) => void>();
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  publish(frame: Extract<PluginsFrame, { t: "plugins.data" }>): void {
    for (const listener of this.#listeners) listener(frame);
  }
}

/** Global memory-only catalog publication. Worker availability is just a fact. */
export class PluginCatalogSource implements FrameSource {
  readonly #listeners = new Set<(frame: ServerFrame) => void>();
  constructor(readonly get: () => PluginCatalogSnapshot) {}
  snapshot(): ServerFrame {
    return { t: "plugins.snapshot", ...this.get() };
  }
  listen(listener: (frame: ServerFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  publish(): void {
    const frame = this.snapshot();
    for (const listener of this.#listeners) listener(frame);
  }
}

/** Each socket owns exactly its selected session, not a mirrored session map. */
export class PluginControlSource implements FrameSource {
  readonly #listeners = new Set<() => void>();
  constructor(
    readonly get: (
      sessionID: string | null,
    ) => Extract<PluginsFrame, { t: "plugins.controls" }>,
  ) {}
  listen(): () => void {
    return () => {};
  }
  publish(): void {
    for (const listener of this.#listeners) listener();
  }
  open(view: () => ViewLease): FrameSource {
    const listeners = new Set<(frame: ServerFrame) => void>();
    let signature: string | undefined;
    const snapshot = () => {
      const selected = view().selected;
      const frame = this.get(isSessionID(selected) ? selected : null);
      signature = JSON.stringify(frame);
      return frame;
    };
    const emit = () => {
      const before = signature;
      const frame = snapshot();
      if (before === signature) return;
      for (const listener of listeners) listener(frame);
    };
    this.#listeners.add(emit);
    return {
      snapshot,
      viewChanged: emit,
      entriesChanged: emit,
      listen(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: () => {
        this.#listeners.delete(emit);
        listeners.clear();
      },
    };
  }
}
