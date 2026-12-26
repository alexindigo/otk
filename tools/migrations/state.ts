// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import type { OtkDb } from "@otk/store";
import { openApplicationStore } from "../../core/application-store.ts";
import { tryStateLock } from "../../core/state-lock.ts";

export interface MigrationResult {
  candidates: number;
  proven?: number;
  unproven?: number;
  rewritten: number;
  collisionsRejected: number;
  examples: [string, string][];
  projectRoots?: string[];
}

async function copyDatabase(source: string, destination: string) {
  await Deno.copyFile(join(source, "otk.db"), join(destination, "otk.db"));
  for (const name of ["otk.db-wal", "otk.db-shm"]) {
    try {
      await Deno.copyFile(join(source, name), join(destination, name));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

async function makeBackup(state: string, tool: string): Promise<string> {
  const parent = join(state, "backups");
  await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
  for (;;) {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
    const stamp = local.toISOString().slice(0, 19).replaceAll(/[-:]/g, "")
      .replace("T", "-");
    const backup = join(parent, `${stamp}-${tool}`);
    try {
      await Deno.mkdir(backup, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      await new Promise<void>(function nextTimestamp(resolve) {
        setTimeout(resolve, 1000 - now.getMilliseconds());
      });
      continue;
    }
    await copyDatabase(state, backup);
    return backup;
  }
}

export async function migrateState(
  state: string,
  tool: string,
  apply: boolean,
  migrate: (store: OtkDb) => MigrationResult,
): Promise<MigrationResult> {
  using lock = await tryStateLock(state);
  if (!lock) throw new Error("Stop OTK first");
  if (!(await Deno.stat(join(state, "otk.db"))).isFile) {
    throw new Error("OTK state does not contain a regular otk.db file");
  }
  const backup = await makeBackup(state, tool);
  console.log(`Backup: ${backup}`);
  const temporary = apply ? undefined : await Deno.makeTempDir({
    dir: join(state, "backups"),
    prefix: ".preview-",
  });
  try {
    if (temporary) await copyDatabase(backup, temporary);
    const store = openApplicationStore(temporary ?? state, { busyms: 0 });
    try {
      return migrate(store);
    } finally {
      await store.close();
    }
  } finally {
    if (temporary) await Deno.remove(temporary, { recursive: true });
  }
}
