// SPDX-License-Identifier: LGPL-3.0-only
import type { DurablePluginStorage, PluginStorage } from "@otk/harness";
import { optionalSessionID } from "./ids.ts";
import { toolChild } from "./tool-interpretation.ts";

const prefix = (parent: string, message?: string) =>
  `helper-edges/1/${encodeURIComponent(parent)}/` +
  (message === undefined ? "" : `${encodeURIComponent(message)}/`);
const key = (parent: string, message: string, call: string) =>
  prefix(parent, message) + encodeURIComponent(call);

/** Stock V2 stores Tool.Called, but Tool.Progress is ephemeral. Retain only
 * the native edge, never the tool body, child transcript or progress summary. */
export class HelperEdges {
  #storage?: PluginStorage;
  #durable?: DurablePluginStorage;
  constructor(readonly diagnostic: (cause: unknown) => void) {}

  bind(storage: PluginStorage): void {
    this.#storage = storage;
  }

  bindDurable(storage: DurablePluginStorage): void {
    this.#durable = storage;
  }

  #access<T>(run: (storage: PluginStorage) => T): T | undefined {
    if (!this.#storage) return;
    try {
      return run(this.#storage);
    } catch (cause) {
      this.diagnostic(cause);
    }
  }

  observe(
    parent: string,
    message: string,
    call: string,
    metadata: unknown,
  ): void | Promise<void> {
    const child = optionalSessionID(toolChild(metadata));
    if (!child || child === parent) return;
    const edge = key(parent, message, call);
    if (this.#durable) {
      if (this.#durable.get(edge) === child) return;
      return this.#durable.batch([{ op: "put", key: edge, value: child }]);
    }
    this.#access((storage) => {
      if (storage.get(edge) !== child) storage.set(edge, child);
    });
  }

  child(parent: string, message: string, call: string): string | undefined {
    const edge = key(parent, message, call);
    return this.#durable
      ? this.#durable.get(edge)
      : this.#access((storage) => storage.get(edge));
  }

  retire(
    parent: string,
    message?: string,
    call?: string,
  ): void | Promise<void> {
    if (this.#durable) {
      return this.#retireDurable(this.#durable, parent, message, call);
    }
    this.#access((storage) => {
      if (message !== undefined && call !== undefined) {
        const edge = key(parent, message, call);
        if (storage.get(edge) !== undefined) storage.delete(edge);
        return;
      }
      const scope = prefix(parent, message);
      for (;;) {
        const rows = storage.scan({ prefix: scope, limit: 32 });
        if (!rows.length) return;
        storage.transaction(() => {
          for (const row of rows) storage.delete(row.key);
        });
      }
    });
  }

  async #retireDurable(
    storage: DurablePluginStorage,
    parent: string,
    message?: string,
    call?: string,
  ): Promise<void> {
    if (message !== undefined && call !== undefined) {
      const edge = key(parent, message, call);
      if (storage.get(edge) !== undefined) {
        await storage.batch([{ op: "delete", key: edge }]);
      }
      return;
    }
    const scope = prefix(parent, message);
    for (;;) {
      const rows = storage.scan({ prefix: scope, limit: 32 });
      if (!rows.length) return;
      await storage.batch(rows.map(({ key }) => ({ op: "delete", key })));
    }
  }
}
