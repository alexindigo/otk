// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, join, normalize } from "@std/path";
import { type HostKeyPolicy, isSshHostKeyAlias } from "./args.ts";

const TARGET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Validate a per-target key used for `<stateDir>/known-hosts/<targetKey>`. */
export function validateKnownHostsKey(targetKey: string): string {
  if (
    !TARGET_KEY_PATTERN.test(targetKey) ||
    targetKey === "." ||
    targetKey === ".."
  ) {
    throw new Error(`Invalid known_hosts target key "${targetKey}"`);
  }
  return targetKey;
}

export interface KnownHostsLease {
  readonly knownHostsFile?: string;
  readonly hostKeyPolicy: HostKeyPolicy;
  /** Attempt to atomically publish a newly pinned host key as soon as the
   *  handshake completes so concurrent connections don't wait for a long job. */
  tryCommitEarly(): Promise<boolean>;
  /** Finalize the pin (atomic rename if non-empty, else remove temp file). */
  commit(): Promise<void>;
  /** Release any held per-target pin lock (idempotent). */
  release(): void;
}

async function fileSize(path: string): Promise<number> {
  try {
    const info = await Deno.stat(path);
    return info.isFile ? info.size : 0;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return 0;
    throw error;
  }
}

/** Per-target serialized atomic `known_hosts` store under `<stateDir>/known-hosts/`. */
export class KnownHostsStore {
  readonly #dir: string;
  readonly #locks = new Map<string, Set<() => void>>();

  constructor(stateDir: string) {
    if (!stateDir || !isAbsolute(stateDir)) {
      throw new Error("KnownHostsStore stateDir must be an absolute path");
    }
    this.#dir = join(normalize(stateDir), "known-hosts");
  }

  get dir(): string {
    return this.#dir;
  }

  pathFor(targetKey: string): string {
    return join(this.#dir, validateKnownHostsKey(targetKey));
  }

  async hasPinned(targetKey: string): Promise<boolean> {
    return (await fileSize(this.pathFor(targetKey))) > 0;
  }

  /** Return the per-target TOFU name, null for an opaque pin, or undefined if unpinned. */
  async pinnedHostAlias(targetKey: string): Promise<string | null | undefined> {
    try {
      const content = await Deno.readTextFile(this.pathFor(targetKey));
      const line = content.split("\n").map((row) => row.trim())
        .find((row) => row && !row.startsWith("#"));
      const name = line?.split(/\s+/, 1)[0];
      if (!name) return undefined;
      return isSshHostKeyAlias(name) ? name : null;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
  }

  async #acquireLock(key: string, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const queue = this.#locks.get(key);
    const waiters = queue ?? new Set<() => void>();
    if (!queue) {
      this.#locks.set(key, waiters);
    } else {
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          waiters.delete(grant);
          reject(signal?.reason);
        };
        waiters.add(grant);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else {
        this.#locks.delete(key);
      }
    };
  }

  /** Atomically write explicit host-key material for `targetKey` (e.g. cloud-init). */
  async pin(targetKey: string, content: string): Promise<string> {
    const key = validateKnownHostsKey(targetKey);
    const release = await this.#acquireLock(key);
    const finalPath = this.pathFor(key);
    const tmpPath = join(this.#dir, `.${key}.pin.${crypto.randomUUID()}`);
    try {
      await Deno.mkdir(this.#dir, { recursive: true, mode: 0o700 });
      await Deno.writeTextFile(tmpPath, content, { mode: 0o600 });
      await Deno.chmod(tmpPath, 0o600);
      await Deno.rename(tmpPath, finalPath);
      return finalPath;
    } catch (error) {
      await Deno.remove(tmpPath).catch(() => {});
      throw error;
    } finally {
      release();
    }
  }

  /** Remove any pinned host key for `targetKey` (serialized with in-flight pins). */
  async forget(targetKey: string): Promise<boolean> {
    const key = validateKnownHostsKey(targetKey);
    const release = await this.#acquireLock(key);
    try {
      await Deno.remove(this.pathFor(key));
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    } finally {
      release();
    }
  }

  /** Acquire host-key settings for a connection:
   *  - Already pinned: returns `StrictHostKeyChecking=yes` immediately with no lock.
   *  - Unpinned: serializes first-connect `accept-new` into a private temp file and
   *    atomically renames it into `<stateDir>/known-hosts/<targetKey>` on commit. */
  async acquire(
    targetKey: string,
    signal?: AbortSignal,
  ): Promise<KnownHostsLease> {
    signal?.throwIfAborted();
    const key = validateKnownHostsKey(targetKey);
    const finalPath = this.pathFor(key);
    const strict: KnownHostsLease = {
      knownHostsFile: finalPath,
      hostKeyPolicy: "strict",
      tryCommitEarly: () => Promise.resolve(false),
      commit: () => Promise.resolve(),
      release() {},
    };
    const pinned = await this.hasPinned(key);
    signal?.throwIfAborted();
    if (pinned) return strict;

    const releaseLock = await this.#acquireLock(key, signal);
    const tmpPath = join(this.#dir, `.${key}.pin.${crypto.randomUUID()}`);
    try {
      signal?.throwIfAborted();
      const nowPinned = await this.hasPinned(key);
      signal?.throwIfAborted();
      if (nowPinned) {
        releaseLock();
        return strict;
      }
      await Deno.mkdir(this.#dir, { recursive: true, mode: 0o700 });
      await Deno.writeTextFile(tmpPath, "", { mode: 0o600 });
      await Deno.chmod(tmpPath, 0o600);
      signal?.throwIfAborted();
    } catch (error) {
      await Deno.remove(tmpPath).catch(() => {});
      releaseLock();
      throw error;
    }

    let settled = false;
    const publishIfNonEmpty = async (
      cleanupIfEmpty: boolean,
    ): Promise<boolean> => {
      if (settled) return false;
      const size = await fileSize(tmpPath);
      if (size > 0) {
        settled = true;
        try {
          await Deno.chmod(tmpPath, 0o600).catch(() => {});
          await Deno.rename(tmpPath, finalPath);
        } catch (error) {
          await Deno.remove(tmpPath).catch(() => {});
          throw error;
        } finally {
          releaseLock();
        }
        return true;
      }
      if (cleanupIfEmpty) {
        settled = true;
        await Deno.remove(tmpPath).catch(() => {});
        releaseLock();
      }
      return false;
    };

    return {
      knownHostsFile: tmpPath,
      hostKeyPolicy: "accept-new",
      tryCommitEarly: () => publishIfNonEmpty(false),
      commit: async () => {
        await publishIfNonEmpty(true);
      },
      release: () => {
        if (!settled) {
          settled = true;
          void Deno.remove(tmpPath).catch(() => {});
        }
        releaseLock();
      },
    };
  }
}

const storesByStateDir = new Map<string, KnownHostsStore>();

/** Return the process-shared `KnownHostsStore` for a given `stateDir` so
 *  concurrent connections to the same unpinned target serialize cleanly. */
export function sharedKnownHostsStore(stateDir: string): KnownHostsStore {
  const key = normalize(stateDir);
  let store = storesByStateDir.get(key);
  if (!store) {
    store = new KnownHostsStore(key);
    storesByStateDir.set(key, store);
  }
  return store;
}
