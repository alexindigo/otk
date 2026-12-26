// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import {
  renderGitSigningWrapper,
  signingWrapperMarker,
} from "./git-wrapper.ts";
import {
  containerSshShimMarker,
  renderContainerSshShim,
  renderGitSshAuthWrapper,
  sshAuthWrapperMarker,
} from "./ssh-auth-wrapper.ts";

const markerName = ".otk-owned";
const markerText = "OTK git signing sockets v1\n";

export function checkDirectoryOwner(
  path: string,
  stat: Pick<Deno.FileInfo, "isDirectory" | "isSymlink" | "uid">,
  uid: number,
) {
  if (!stat.isDirectory || stat.isSymlink || stat.uid !== uid) {
    throw new Error(`Git signing directory conflict: ${path}`);
  }
}

async function createIfMissing(path: string): Promise<boolean> {
  try {
    await Deno.mkdir(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    return false;
  }
}

async function checkMarker(directory: string, uid: number) {
  const path = join(directory, markerName);
  try {
    const stat = await Deno.lstat(path);
    if (
      stat.isFile && !stat.isSymlink && stat.uid === uid &&
      stat.size === markerText.length &&
      await Deno.readTextFile(path) === markerText
    ) return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  throw new Error(`Git signing directory marker conflict: ${directory}`);
}

function components(home: string, relative: string): string[] {
  const directories = [home];
  for (const part of relative.split("/")) {
    directories.push(join(directories.at(-1)!, part));
  }
  return directories;
}

async function checkedPath(
  directories: string[],
  uid: number,
  create: boolean,
  mark: boolean,
) {
  let added = false;
  for (const [index, path] of directories.entries()) {
    added = create && index > 0 && await createIfMissing(path);
    checkDirectoryOwner(path, await Deno.lstat(path), uid);
  }
  const last = directories.at(-1)!;
  if (mark) {
    if (added) {
      await Deno.writeTextFile(join(last, markerName), markerText, {
        createNew: true,
        mode: 0o600,
      });
    }
    await checkMarker(last, uid);
  }
  return last;
}

export interface SigningDirectory {
  readonly path: string;
  validate(): Promise<void>;
}

async function prepareSigningDirectory(
  home: string,
  target: "host" | "container",
  uid: number,
): Promise<SigningDirectory> {
  const directories = components(
    home,
    target === "host" ? ".local/share/otk/signing" : ".local/share/otk-signing",
  );
  const path = await checkedPath(directories, uid, true, true);
  return {
    path,
    async validate() {
      await checkedPath(directories, uid, false, true);
    },
  };
}

/** Upgrade managed wrappers by rename, never truncate an executable in use. */
async function installSigningWrapper(
  path: string,
  uid: number,
  body: string,
  marker: string,
) {
  try {
    await Deno.writeTextFile(path, body, {
      createNew: true,
      mode: 0o700,
    });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    const stat = await Deno.lstat(path);
    if (
      !stat.isFile || stat.uid !== uid || stat.size > 16384 ||
      (stat.mode! & 0o100) === 0
    ) {
      throw new Error(
        `Git signing wrapper conflicts with an existing file: ${path}`,
      );
    }
    const previous = await Deno.readTextFile(path);
    if (previous.split("\n")[1] !== marker) {
      throw new Error(
        `Git signing wrapper conflicts with an existing file: ${path}`,
      );
    }
    if (previous === body) return;
    const next = await Deno.makeTempFile({
      dir: dirname(path),
      prefix: ".otk-signing-",
    });
    try {
      await Deno.writeTextFile(next, body);
      await Deno.chmod(next, 0o700);
      const current = await Deno.lstat(path);
      if (
        current.dev !== stat.dev || current.ino !== stat.ino ||
        await Deno.readTextFile(path) !== previous
      ) {
        throw new Error(`Git signing wrapper changed during upgrade: ${path}`);
      }
      await Deno.rename(next, path);
    } finally {
      await Deno.remove(next).catch(function ignoreRenamedTemp(error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  }
}

export async function installSigning(
  home: string,
  target: "host" | "container",
  uid: number,
  onWarning?: (message: string) => void,
): Promise<SigningDirectory> {
  const directory = await prepareSigningDirectory(home, target, uid);
  const signingWrapper = renderGitSigningWrapper(target);
  // Existing host Git config points at the signer beside the broker socket.
  if (target === "host") {
    await installSigningWrapper(
      join(directory.path, "git-ssh-sign"),
      uid,
      signingWrapper,
      signingWrapperMarker,
    );
  }

  function handleBinError(error: unknown): void {
    if (target === "container") throw error;
    onWarning?.(error instanceof Error ? error.message : String(error));
  }
  let bin: string;
  try {
    bin = await checkedPath(components(home, ".local/bin"), uid, true, false);
  } catch (error) {
    handleBinError(error);
    return directory;
  }
  try {
    await installSigningWrapper(
      join(bin, "git-ssh-sign"),
      uid,
      signingWrapper,
      signingWrapperMarker,
    );
  } catch (error) {
    handleBinError(error);
  }
  try {
    await installSigningWrapper(
      join(bin, "git-ssh-auth"),
      uid,
      renderGitSshAuthWrapper(target),
      sshAuthWrapperMarker,
    );
  } catch (error) {
    handleBinError(error);
  }
  if (target === "container") {
    try {
      await installSigningWrapper(
        join(bin, "otk-ssh"),
        uid,
        renderContainerSshShim(),
        containerSshShimMarker,
      );
    } catch (error) {
      handleBinError(error);
    }
  }
  return directory;
}

/** Read the owner of something this process just created in trusted OTK state. */
export async function signingProcessOwner(state: string): Promise<number> {
  const witness = await Deno.makeTempDir({
    dir: state,
    prefix: ".signing-owner-",
  });
  try {
    const { uid } = await Deno.lstat(witness);
    if (uid == null) {
      throw new Error("Cannot determine the OTK signing directory owner");
    }
    return uid;
  } finally {
    await Deno.remove(witness);
  }
}

export function signingSocketName(prefix: "a" | "b"): string {
  return `${prefix}-${crypto.getRandomValues(new Uint8Array(5)).toHex()}`;
}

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
      ) await Deno.remove(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
}
