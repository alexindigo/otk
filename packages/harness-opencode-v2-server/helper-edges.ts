// SPDX-License-Identifier: LGPL-3.0-only
import type { Storage } from "@otk/contract";
import { optionalSessionID } from "./ids.ts";
import { putRecord, Records } from "./records.ts";
import { toolChild } from "./tool-interpretation.ts";

const prefix = (parent: string, message?: string) =>
  `helper-edges/1/${encodeURIComponent(parent)}/` +
  (message === undefined ? "" : `${encodeURIComponent(message)}/`);
const key = (parent: string, message: string, call: string) =>
  prefix(parent, message) + encodeURIComponent(call);

/** Stock V2 stores Tool.Called, but Tool.Progress is ephemeral. Retain only
 * the native edge, never the tool body, child transcript or progress summary. */
export class HelperEdges {
  readonly #records: Records;
  constructor(
    readonly diagnostic: (cause: unknown) => void,
    storage?: () => Storage | undefined,
  ) {
    this.#records = new Records(storage);
  }

  async #access<T>(run: () => Promise<T>): Promise<T | undefined> {
    if (!this.#records.storage()) return;
    try {
      return await run();
    } catch (cause) {
      this.diagnostic(cause);
    }
  }

  async observe(
    parent: string,
    message: string,
    call: string,
    metadata: unknown,
  ) {
    const child = optionalSessionID(toolChild(metadata));
    if (!child || child === parent) return;
    await this.#access(() =>
      this.#records.ordered(async () => {
        const edge = key(parent, message, call);
        if (await this.#records.get(edge) !== child) {
          await this.#records.batch([putRecord(edge, child)]);
        }
      })
    );
  }

  child(
    parent: string,
    message: string,
    call: string,
  ): Promise<string | undefined> | undefined {
    if (this.#records.storage()) {
      return this.#access(() =>
        this.#records.ordered(() =>
          this.#records.get(key(parent, message, call))
        )
      );
    }
  }

  async retire(parent: string, message?: string, call?: string): Promise<void> {
    await this.#access(() =>
      this.#records.ordered(async () => {
        if (message !== undefined && call !== undefined) {
          const edge = key(parent, message, call);
          if (await this.#records.get(edge) !== undefined) {
            await this.#records.batch([{ kind: "delete", key: edge }]);
          }
          return;
        }
        const scope = prefix(parent, message);
        for (;;) {
          const rows = await this.#records.scan(scope, 32);
          if (!rows.length) return;
          await this.#records.batch(
            rows.map(({ key }) => ({ kind: "delete", key })),
          );
        }
      })
    );
  }

  close(): Promise<void> {
    return this.#records.close();
  }
}
