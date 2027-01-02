// SPDX-License-Identifier: LGPL-3.0-only
/**
 * The fast lane (`deno task test:fast`): every test file that passes with no
 * `prepare:test`, no native binary and no browser, plus everything under
 * `tests/story/`. Membership is the roots below minus the files listed in
 * `fast-exclusions.json`, each excluded for a reason measured in a guest
 * without preparation. A new test file under a root joins the lane; if it
 * needs preparation, list it there with its reason. The existing tiers keep
 * running everything they run today.
 */
import { fromFileUrl, join } from "@std/path";
import exclusions from "./fast-exclusions.json" with { type: "json" };

/** Directories whose test files form the lane. */
export const roots = [
  "core",
  "packages",
  "scripts/tests",
  "tests/arch",
  "tests/reuse",
  "tests/story",
  "tests/support",
  "tests/unit",
] as const;

/** Test files under the roots that need something the lane does not have. */
export const excluded: Readonly<Record<string, readonly string[]>> = exclusions;

/**
 * Permissions of the lane's `deno test`, the narrowest set that works. Read,
 * write, env, net and run are unscoped because lane tests need them so: they
 * spawn helper executables they generate under TMPDIR, connect to Unix
 * sockets there, and create symlinks (Deno requires unscoped read and write
 * for `Deno.symlink`). The digest scheduler reads free memory.
 */
export const lanePermissions = [
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-net",
  "--allow-run",
  "--allow-sys=systemMemoryInfo,hostname",
] as const;

/** Environment passed to the lane: no OTK_TEST_* or browser settings. */
export const forwardedEnv = [
  "HOME",
  "USER",
  "LANG",
  "PATH",
  "TMPDIR",
  "NO_COLOR",
  "DENO_DIR",
  "DENO_JOBS",
] as const;

const testFile = /(_test|\.test)\.tsx?$|\.story\.tsx?$/;

/** Selects lane files from repository-relative paths, sorted. */
export function laneFiles(paths: Iterable<string>): string[] {
  const skip = new Set(Object.values(excluded).flat());
  return [...paths].filter((path) =>
    testFile.test(path) && !skip.has(path) &&
    !path.split("/").includes("node_modules") &&
    roots.some((root) => path.startsWith(`${root}/`))
  ).sort();
}

/** Builds the child environment from the caller's variables. */
export function laneEnv(
  read: (name: string) => string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of forwardedEnv) {
    const value = read(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Arguments of the lane's `deno test`; extra arguments go before files. */
export function laneArgs(
  files: readonly string[],
  extra: readonly string[] = [],
): string[] {
  return [
    "test",
    "--unstable-worker-options",
    ...lanePermissions,
    "--parallel",
    ...extra,
    ...files,
  ];
}

async function walk(repo: string, directory: string, out: string[]) {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(join(repo, directory)));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory && entry.name !== "node_modules") {
      await walk(repo, path, out);
    } else if (entry.isFile) out.push(path);
  }
}

/** Lists the lane's files in a repository checkout. */
export async function collectLane(repo: string): Promise<string[]> {
  const paths: string[] = [];
  for (const root of roots) await walk(repo, root, paths);
  return laneFiles(paths);
}

async function main(args: string[]): Promise<number> {
  const repo = fromFileUrl(new URL("../../", import.meta.url));
  const files = await collectLane(repo);
  if (args.includes("--list")) {
    console.log(files.join("\n"));
    return 0;
  }
  console.info(`Fast lane: ${files.length} test files`);
  const child = new Deno.Command(Deno.execPath(), {
    args: laneArgs(files, args),
    cwd: repo,
    clearEnv: true,
    env: laneEnv((name) => Deno.env.get(name)),
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  return (await child.status).code;
}

if (import.meta.main) Deno.exit(await main(Deno.args));
