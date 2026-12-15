// SPDX-License-Identifier: LGPL-3.0-only
import type { Admission } from "@otk/contract";
import type { DatabaseSync } from "node:sqlite";
import type { Client } from "./client.ts";
import { DigestNativeDb } from "./digest-db.ts";
import {
  type NativeProjectRoot,
  projectFileMatches,
  readProvenProjectSeeds,
} from "./project-seeds.ts";

type ProjectScope = Parameters<typeof readProvenProjectSeeds>[3];
type ProjectInventory = Awaited<ReturnType<typeof readProvenProjectSeeds>>;

/** Only a native API inventory matching the registered file can prove population. */
export async function readLocalProjects(
  client: Pick<Client, "json">,
  file: string,
  signal: AbortSignal,
  options: ProjectScope,
  unavailable: (error: unknown) => void,
  admission?: Admission,
): Promise<ProjectInventory | undefined> {
  signal.throwIfAborted();
  let native: DigestNativeDb | undefined;
  let proven = false;
  function assertCurrent(): void {
    signal.throwIfAborted();
    options.assertCurrent();
    if (native!.fileIdentity() !== native!.identity) {
      throw new Error("Native project file changed");
    }
  }
  async function admitted<T>(read: () => T): Promise<T> {
    const permit = await admission?.acquire({ lane: "background" }, { signal });
    try {
      signal.throwIfAborted();
      options.assertCurrent();
      return read();
    } finally {
      permit?.release();
    }
  }
  function read<T>(select: (db: DatabaseSync) => T): Promise<T> {
    return admitted(function selectCurrent() {
      assertCurrent();
      const value = select(native!.db);
      assertCurrent();
      return value;
    });
  }
  try {
    native = await admitted(function openProjects() {
      return new DigestNativeDb(file);
    });
    const registered = await client.json<NativeProjectRoot[]>("/project", {
      lane: "background",
      signal,
    });
    if (
      !await read(function proveProjectFile(db) {
        return projectFileMatches(db, registered);
      })
    ) return;
    proven = true;
    return await readProvenProjectSeeds(
      read,
      `opencode-v1:${native.file}`,
      registered,
      { ...options, assertCurrent },
    );
  } catch (error) {
    signal.throwIfAborted();
    options.assertCurrent();
    if (proven) throw error;
    if (!(error instanceof Deno.errors.NotFound)) unavailable(error);
  } finally {
    native?.close();
  }
}
