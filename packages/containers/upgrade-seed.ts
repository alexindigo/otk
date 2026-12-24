// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { removeFile } from "./registration.ts";
import policy from "./upgrade-home.json" with { type: "json" };

async function entryInfo(path: string): Promise<Deno.FileInfo | undefined> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function makePrivateDirectory(path: string): Promise<void> {
  try {
    await Deno.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
}

function seedableName(name: string): boolean {
  return !["backup", "backups", "cache", ".cache", "logs", "tmp"].includes(
    name,
  ) &&
    !name.startsWith("probe-") && !name.startsWith(".#lk") &&
    !/\.(?:lock|bak|backup)(?:\.|$)|~$/.test(name) &&
    name !== policy.database && !name.startsWith(`${policy.database}-`);
}

async function verifyOpenedSource(file: FileHandle, expected: string) {
  // Verify the held file itself: the live source may replace an ancestor
  // between lstat and open. Deno restricts direct reads of procfs.
  const actual = await new Deno.Command("/usr/bin/readlink", {
    args: ["--zero", "--", `/proc/${Deno.pid}/fd/${file.fd}`],
    clearEnv: true,
    stdin: "null",
    stderr: "null",
  }).output();
  if (
    !actual.success ||
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        actual.stdout,
      ) !==
      `${expected}\0`
  ) {
    throw new Error("Opened source is outside its approved private path");
  }
}

async function copyPrivateFile(from: string, to: string, parent: string) {
  if (await entryInfo(to)) return;
  const file = await open(
    from,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile()) return;
    await verifyOpenedSource(file, from);
    const staged = await Deno.makeTempFile({ dir: parent, prefix: ".seed-" });
    try {
      await Deno.chmod(staged, 0o600);
      await Deno.writeFile(staged, await file.readFile());
      // A link publishes the complete file without replacing even a symlink.
      await Deno.link(staged, to);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    } finally {
      await removeFile(staged);
    }
  } finally {
    await file.close();
  }
}

async function copyEntry(
  from: string,
  to: string,
  [name, ...parts]: readonly string[],
  expected: "file" | "directory" | "either",
): Promise<void> {
  const source = join(from, name);
  const target = join(to, name);
  const info = await entryInfo(source);
  if (info?.isDirectory && (parts.length || expected !== "file")) {
    await makePrivateDirectory(target);
    if (!(await entryInfo(target))?.isDirectory) return;
    if (parts.length) {
      await copyEntry(source, target, parts, expected);
    } else {
      for await (const child of Deno.readDir(source)) {
        if (seedableName(child.name)) {
          await copyEntry(source, target, [child.name], "either");
        }
      }
    }
  } else if (info?.isFile && !parts.length && expected !== "directory") {
    await copyPrivateFile(source, target, to);
  }
}

/** Seed only approved private-home paths; storage and session history stay separate. */
export async function seedUpgradeHome(
  sourceHome: string,
  targetHome: string,
): Promise<void> {
  try {
    if (!(await entryInfo(sourceHome))?.isDirectory) return;
    await makePrivateDirectory(targetHome);
    if (!(await entryInfo(targetHome))?.isDirectory) {
      throw new Error("Target home is not a directory");
    }
    const source = await Deno.realPath(sourceHome);
    const target = await Deno.realPath(targetHome);
    for (const relative of policy.files) {
      await copyEntry(source, target, relative.split("/"), "file");
    }
    for (const relative of policy.directories) {
      await copyEntry(source, target, relative.split("/"), "directory");
    }
  } catch {
    throw new Error("Could not seed the private container home for upgrade");
  }
}
