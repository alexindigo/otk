// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import type {
  DatabaseStorageUsage,
  InstanceStorageUsage,
  StorageUsage,
} from "@otk/protocol";
import type { OtkDb } from "@otk/store";
import type { InstanceRegistry } from "../instances.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import { readExecution } from "../requests/policies.ts";

/** Missing optional files are distinct from an unreadable database. */
async function measureDatabaseFile(
  path: string,
): Promise<DatabaseStorageUsage | undefined> {
  try {
    let database: Deno.FileInfo;
    try {
      database = await Deno.stat(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    if (!database.isFile) return { state: "unavailable" };
    let walBytes = 0;
    try {
      const wal = await Deno.stat(`${path}-wal`);
      if (!wal.isFile) return { state: "unavailable" };
      walBytes = wal.size;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return { state: "available", databaseBytes: database.size, walBytes };
  } catch {
    return { state: "unavailable" };
  }
}

/** Workers own SQLite; the serving thread only stats their private files. */
export async function measureInstanceStorage(
  instanceID: string,
  digestStatePath: string,
): Promise<InstanceStorageUsage> {
  const digest =
    await measureDatabaseFile(join(digestStatePath, "digest.db")) ??
      { state: "unavailable" };
  let reader: DatabaseStorageUsage | undefined;
  try {
    for await (const entry of Deno.readDir(join(digestStatePath, "readers"))) {
      if (!entry.isDirectory) continue;
      for (const filename of ["digest.db", "otk.db"]) {
        const measured = await measureDatabaseFile(
          join(digestStatePath, "readers", entry.name, filename),
        );
        if (!measured) continue;
        if (measured.state !== "available") {
          return { instanceID, digest, reader: { state: "unavailable" } };
        }
        if (!reader) {
          reader = { state: "available", databaseBytes: 0, walBytes: 0 };
        }
        if (reader.state === "available") {
          reader.databaseBytes += measured.databaseBytes;
          reader.walBytes += measured.walBytes;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      reader = { state: "unavailable" };
    }
  }
  return { instanceID, digest, ...(reader ? { reader } : {}) };
}

export function registerStorageUsage(
  rpc: RpcRegistry,
  options: {
    store: Pick<OtkDb, "measure">;
    instances: Pick<InstanceRegistry, "values">;
    now?: () => number;
  },
): void {
  rpc.register("storage.usage", {
    execution: readExecution(() => ({})),
    params: () => ({}),
    handler: async (): Promise<StorageUsage> => {
      const userData = options.store.measure();
      const instances: InstanceStorageUsage[] = [];
      for (const instance of options.instances.values()) {
        const path = instance.digest?.descriptor.digestStatePath;
        instances.push(
          path ? await measureInstanceStorage(instance.descriptor.id, path) : {
            instanceID: instance.descriptor.id,
            digest: { state: "unsupported" },
          },
        );
      }
      return {
        sampledAt: (options.now ?? Date.now)(),
        userData,
        instances,
      };
    },
  });
}
