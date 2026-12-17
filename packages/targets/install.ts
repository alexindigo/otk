// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join, resolve } from "@std/path";
import {
  isManagedTargetsWrapper,
  renderTargetsCliWrapper,
} from "./cli-wrapper.ts";

export const TARGETS_DIR_REL = ".local/share/otk-targets";
export const TARGETS_SOCKET_NAME = "broker.sock";
export const TARGETS_BROKER_FILE = "broker.json";

const TARGETS_MARKER_NAME = ".otk-owned";
const TARGETS_MARKER_TEXT = "OTK compute target broker v1\n";

export interface TargetsDirectory {
  readonly path: string;
  readonly socketPath: string;
  readonly brokerPath: string;
  readonly cliPath: string;
  validate(): Promise<void>;
}

export interface TargetBrokerMetadata {
  readonly v: 1;
  readonly transport: "unix";
  readonly path: string;
  readonly token: string;
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Generate an unpredictable Unix socket filename (`b-<10 hex chars>`). */
export function targetSocketName(): string {
  return `b-${randomHex(5)}`;
}

/** Generate a 256-bit random Bearer token for a broker lease. */
export function generateBrokerToken(): string {
  return randomHex(32);
}

function components(home: string, relative: string): string[] {
  const directories = [home];
  for (const part of relative.split("/")) {
    directories.push(join(directories.at(-1)!, part));
  }
  return directories;
}

function checkDirectoryStat(
  path: string,
  stat: Pick<Deno.FileInfo, "isDirectory" | "isSymlink" | "uid">,
  uid?: number,
): void {
  if (
    !stat.isDirectory || stat.isSymlink ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error(`Compute targets directory conflict: ${path}`);
  }
}

async function ensurePrivateDir(
  path: string,
  uid: number | undefined,
  create: boolean,
): Promise<boolean> {
  let created = false;
  if (create) {
    try {
      await Deno.mkdir(path, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  const stat = await Deno.lstat(path);
  checkDirectoryStat(path, stat, uid);
  return created;
}

async function ensureMarker(
  directory: string,
  uid: number | undefined,
  create: boolean,
): Promise<void> {
  const markerPath = join(directory, TARGETS_MARKER_NAME);
  if (create) {
    try {
      await Deno.writeTextFile(markerPath, TARGETS_MARKER_TEXT, {
        createNew: true,
        mode: 0o600,
      });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  try {
    const stat = await Deno.lstat(markerPath);
    if (
      stat.isFile && !stat.isSymlink &&
      (uid === undefined || stat.uid === uid) &&
      stat.size === TARGETS_MARKER_TEXT.length &&
      await Deno.readTextFile(markerPath) === TARGETS_MARKER_TEXT
    ) {
      return;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  throw new Error(`Compute targets directory marker conflict: ${directory}`);
}

async function checkTree(
  directories: readonly string[],
  uid: number | undefined,
  create: boolean,
  mark: boolean,
): Promise<string> {
  const rootStat = await Deno.lstat(directories[0]);
  if (
    !rootStat.isDirectory || rootStat.isSymlink ||
    (uid !== undefined && rootStat.uid !== uid)
  ) {
    throw new Error(`Compute targets home conflict: ${directories[0]}`);
  }
  for (const dir of directories.slice(1)) {
    await ensurePrivateDir(dir, uid, create);
  }
  const last = directories.at(-1)!;
  if (mark) {
    await ensureMarker(last, uid, create);
  }
  return last;
}

/** Upgrade the container CLI atomically via rename, never truncating or path-chmodding in place. */
export async function installTargetsWrapper(
  path: string,
  uid?: number,
): Promise<void> {
  const body = renderTargetsCliWrapper();
  try {
    await Deno.writeTextFile(path, body, {
      createNew: true,
      mode: 0o700,
    });
    const created = await Deno.lstat(path);
    if (
      !created.isFile || created.isSymlink ||
      (uid !== undefined && created.uid !== uid)
    ) {
      await Deno.remove(path).catch(() => {});
      throw new Error(`otk-target owner mismatch after write: ${path}`);
    }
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
  if (!isManagedTargetsWrapper(previous)) {
    throw new Error(`otk-target conflicts with a non-OTK file: ${path}`);
  }
  if (previous === body && (stat.mode! & 0o100) !== 0) {
    return;
  }
  const next = join(dirname(path), `.otk-target-${randomHex(6)}`);
  try {
    await Deno.writeTextFile(next, body, {
      createNew: true,
      mode: 0o700,
    });
    const nextStat = await Deno.lstat(next);
    if (
      !nextStat.isFile || nextStat.isSymlink ||
      (uid !== undefined && nextStat.uid !== uid)
    ) {
      throw new Error(`otk-target staged wrapper owner mismatch: ${path}`);
    }
    const current = await Deno.lstat(path);
    if (
      !current.isFile || current.isSymlink ||
      current.dev !== stat.dev || current.ino !== stat.ino ||
      (uid !== undefined && current.uid !== uid) ||
      await Deno.readTextFile(path) !== previous
    ) {
      throw new Error(`otk-target changed during upgrade: ${path}`);
    }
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
  const targetDirs = components(home, TARGETS_DIR_REL);
  const path = await checkTree(targetDirs, uid, true, true);
  const bin = await checkTree(components(home, ".local/bin"), uid, true, false);
  const cliPath = join(bin, "otk-target");
  await installTargetsWrapper(cliPath, uid);
  return {
    path,
    socketPath: join(path, TARGETS_SOCKET_NAME),
    brokerPath: join(path, TARGETS_BROKER_FILE),
    cliPath,
    async validate() {
      await checkTree(targetDirs, uid, false, true);
    },
  };
}

/** Capture dev/ino of a bound socket so close removes only the exact socket we created. */
export async function captureOwnedSocket(
  path: string,
  validate: () => Promise<void>,
): Promise<() => Promise<void>> {
  const identity = await Deno.lstat(path);
  return async function removeOwnedSocket() {
    try {
      await validate();
      const current = await Deno.lstat(path);
      if (
        current.isSocket && current.dev === identity.dev &&
        current.ino === identity.ino
      ) {
        await Deno.remove(path);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
}

const metadataLocks = new Map<string, Promise<void>>();

/** Serialize in-process broker metadata operations targeting the same path. */
export async function withBrokerMetadataLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = metadataLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = previous.then(() => gate);
  metadataLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (metadataLocks.get(key) === tail) {
      metadataLocks.delete(key);
    }
  }
}

/** Create a cleanup callback bound to a pre-captured regular file `(dev, ino)` identity. */
export function createOwnedFileRemover(
  path: string,
  identity: Pick<Deno.FileInfo, "dev" | "ino">,
  validate: () => Promise<void>,
): () => Promise<void> {
  const lockKey = resolve(path);
  return async function removeOwnedFile() {
    await withBrokerMetadataLock(lockKey, async () => {
      try {
        await validate();
        const current = await Deno.lstat(path);
        if (
          current.isFile && !current.isSymlink &&
          current.dev === identity.dev && current.ino === identity.ino
        ) {
          await Deno.remove(path);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
  };
}

/** Capture dev/ino of a staged regular file so close removes only the exact file we created. */
export async function captureOwnedFile(
  path: string,
  validate: () => Promise<void>,
): Promise<() => Promise<void>> {
  const identity = await Deno.lstat(path);
  return createOwnedFileRemover(path, identity, validate);
}

/** Atomically stage `0600` `broker.json` via `rename(2)` (never path-chmodding the destination). */
export async function writeBrokerMetadata(
  directory: TargetsDirectory,
  metadata: TargetBrokerMetadata,
  stagingDir?: string,
): Promise<() => Promise<void>> {
  const lockKey = resolve(directory.brokerPath);
  return await withBrokerMetadataLock(lockKey, async () => {
    const payload = JSON.stringify(metadata) + "\n";
    await directory.validate();
    const dirStat = await Deno.lstat(directory.path);
    let stageParent = directory.path;
    let hostPrivateStage = false;
    if (stagingDir) {
      try {
        const stageStat = await Deno.lstat(stagingDir);
        if (
          stageStat.isDirectory && !stageStat.isSymlink &&
          stageStat.dev === dirStat.dev
        ) {
          stageParent = stagingDir;
          hostPrivateStage = true;
        }
      } catch {
        // Fall back to same-directory atomic temp file when stagingDir is absent.
      }
    }
    const staged = join(stageParent, `.broker-${randomHex(6)}.json`);
    let stagedIdentity: Deno.FileInfo;
    try {
      await Deno.writeTextFile(staged, payload, {
        createNew: true,
        mode: 0o600,
      });
      if (hostPrivateStage) {
        await Deno.chmod(staged, 0o600);
      }
      // Capture (dev, ino) from the staged file before rename so overlapping
      // publishers cannot hijack our owned cleanup identity.
      stagedIdentity = await Deno.lstat(staged);
      if (!stagedIdentity.isFile || stagedIdentity.isSymlink) {
        throw new Error(
          `Staged broker metadata is not a regular file: ${staged}`,
        );
      }
      await directory.validate();
      await Deno.rename(staged, directory.brokerPath);
    } finally {
      await Deno.remove(staged).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
    return createOwnedFileRemover(
      directory.brokerPath,
      stagedIdentity,
      directory.validate,
    );
  });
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
