// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";

/** Keep the lock file in place: unlinking it would let another owner lock a different inode. */
export async function tryStateLock(state: string): Promise<Deno.FsFile | null> {
  const file = await Deno.open(join(state, "otk.lock"), {
    read: true,
    write: true,
    create: true,
    mode: 0o600,
  });
  let acquired = false;
  try {
    acquired = await file.tryLock(true);
    return acquired ? file : null;
  } finally {
    if (!acquired) file.close();
  }
}
