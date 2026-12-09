// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";

const ownedName = /^file-v1-[0-9a-f-]{36}$/;

function syncDirectory(path: string): void {
  using handle = Deno.openSync(path, { read: true });
  handle.syncSync();
}

/** A reference is generated here, never from a supplied ID or filename. The
 * directory name predates the ledger; installed state keeps it. */
export class PromptLedgerFiles {
  readonly #root: string;

  constructor(readonly statePath: string) {
    this.#root = join(statePath, "prompt-outbox");
  }

  write(payload: string): string {
    Deno.mkdirSync(this.#root, { mode: 0o700, recursive: true });
    const name = `file-v1-${crypto.randomUUID()}`;
    // No row can refer to this exclusively created file until it is complete.
    const path = join(this.#root, name);
    Deno.writeTextFileSync(path, payload, { createNew: true, mode: 0o600 });
    using file = Deno.openSync(path, { write: true });
    file.syncSync();
    syncDirectory(this.#root);
    syncDirectory(this.statePath);
    return name;
  }

  read(reference: string): string {
    // An older outbox row can still contain its original inline payload.
    return ownedName.test(reference)
      ? Deno.readTextFileSync(join(this.#root, reference))
      : reference;
  }

  remove(reference: string): void {
    if (!ownedName.test(reference)) return;
    try {
      Deno.removeSync(join(this.#root, reference));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  /** Only call after the serving reader has advanced past the retired row. */
  async removeAcknowledged(reference: string): Promise<void> {
    if (!ownedName.test(reference)) return;
    try {
      await Deno.remove(join(this.#root, reference));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  collect(live: ReadonlySet<string>): void {
    try {
      for (const entry of Deno.readDirSync(this.#root)) {
        if (entry.isFile && !live.has(entry.name)) this.remove(entry.name);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}
