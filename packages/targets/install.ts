// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import {
  renderTargetsCliWrapper,
  targetsWrapperMarker,
} from "./cli-wrapper.ts";

export const TARGETS_DIR_REL = ".local/share/otk-targets";
export const TARGETS_SOCKET_NAME = "broker.sock";

export interface TargetsDirectory {
  readonly path: string;
  readonly socketPath: string;
  readonly cliPath: string;
}

function components(home: string, relative: string): string[] {
  const directories = [home];
  for (const part of relative.split("/")) {
    directories.push(join(directories.at(-1)!, part));
  }
  return directories;
}

async function ensurePrivateDir(path: string, uid?: number): Promise<void> {
  try {
    await Deno.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  const stat = await Deno.lstat(path);
  if (
    !stat.isDirectory || stat.isSymlink ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error(`Compute targets directory conflict: ${path}`);
  }
}

async function ensureTree(
  home: string,
  relative: string,
  uid?: number,
): Promise<string> {
  const dirs = components(home, relative);
  const rootStat = await Deno.lstat(dirs[0]);
  if (
    !rootStat.isDirectory || rootStat.isSymlink ||
    (uid !== undefined && rootStat.uid !== uid)
  ) {
    throw new Error(`Compute targets home conflict: ${dirs[0]}`);
  }
  for (const dir of dirs.slice(1)) {
    await ensurePrivateDir(dir, uid);
  }
  return dirs.at(-1)!;
}

/** Upgrade the container CLI atomically via rename, never truncating an in-use executable. */
async function installTargetsWrapper(
  path: string,
  uid?: number,
): Promise<void> {
  const body = renderTargetsCliWrapper();
  try {
    await Deno.writeTextFile(path, body, {
      createNew: true,
      mode: 0o700,
    });
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  const stat = await Deno.lstat(path);
  if (
    !stat.isFile || stat.isSymlink ||
    (uid !== undefined && stat.uid !== uid) ||
    stat.size > 65536
  ) {
    throw new Error(`otk-target conflicts with an existing file: ${path}`);
  }
  const previous = await Deno.readTextFile(path);
  if (previous.split("\n")[1] !== targetsWrapperMarker) {
    throw new Error(`otk-target conflicts with a non-OTK file: ${path}`);
  }
  if (previous === body) {
    if ((stat.mode! & 0o100) === 0) await Deno.chmod(path, 0o700);
    return;
  }
  const next = await Deno.makeTempFile({
    dir: dirname(path),
    prefix: ".otk-target-",
  });
  try {
    await Deno.writeTextFile(next, body);
    await Deno.chmod(next, 0o700);
    await Deno.rename(next, path);
  } finally {
    await Deno.remove(next).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}

/** Prepare the broker socket directory and install `$HOME/.local/bin/otk-target` live. */
export async function installTargets(
  home: string,
  uid?: number,
): Promise<TargetsDirectory> {
  const path = await ensureTree(home, TARGETS_DIR_REL, uid);
  const bin = await ensureTree(home, ".local/bin", uid);
  const cliPath = join(bin, "otk-target");
  await installTargetsWrapper(cliPath, uid);
  return {
    path,
    socketPath: join(path, TARGETS_SOCKET_NAME),
    cliPath,
  };
}

/** Remove an existing Unix socket file before rebinding or on shutdown. */
export async function removeSocketIfPresent(path: string): Promise<void> {
  try {
    const stat = await Deno.lstat(path);
    if (stat.isSocket) await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
