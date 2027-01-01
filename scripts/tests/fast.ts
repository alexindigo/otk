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
import weights from "./fast-weights.json" with { type: "json" };
import { observeUnitOutput } from "./unit.ts";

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

/** Native exclusions within `test:unit` roots; reuse runs in `test:reuse`. */
export function nativeUnitFiles(): string[] {
  return excluded["spawns the native harness binary"].filter((path) =>
    path.startsWith("tests/unit/") || /^packages\/[^/]+\/tests\//.test(path)
  ).sort();
}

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
  "--allow-sys=systemMemoryInfo",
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

function validateShard(index: number, count: number): void {
  if (
    !Number.isSafeInteger(index) || !Number.isSafeInteger(count) ||
    index < 1 || index > count
  ) {
    throw new Error("Shard bounds must be integers with 1 <= index <= count");
  }
}

/** Parses a one-based shard selection such as `1/2`. */
export function parseShard(spec: string): { index: number; count: number } {
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(spec)) {
    throw new Error(`Invalid shard "${spec}": expected i/n with 1 <= i <= n`);
  }
  const [index, count] = spec.split("/").map(Number);
  validateShard(index, count);
  return { index, count };
}

/** Balances measured file weights, using the median for unmeasured files. */
export function shardFiles(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  index: number,
  count: number,
): string[] {
  validateShard(index, count);
  const known = Object.values(weights).sort((a, b) => a - b);
  const middle = Math.floor(known.length / 2);
  const median = known.length === 0
    ? 1
    : known.length % 2
    ? known[middle]
    : (known[middle - 1] + known[middle]) / 2;
  const ordered = files.map((path) => ({
    path,
    weight: weights[path] ?? median,
  })).sort((a, b) =>
    b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
  const shards = Array.from({ length: count }, () => ({
    files: [] as string[],
    weight: 0,
  }));
  for (const file of ordered) {
    let lightest = shards[0];
    for (const shard of shards) {
      if (shard.weight < lightest.weight) lightest = shard;
    }
    lightest.files.push(file.path);
    lightest.weight += file.weight;
  }
  return shards[index - 1].files.sort();
}

/** Consumes the task separator and lane option before forwarding test arguments. */
export function laneOptions(args: readonly string[]): {
  shard?: { index: number; count: number };
  extra: string[];
} {
  const options = args[0] === "--" ? args.slice(1) : args;
  const spec = options.find((arg) => arg.startsWith("--shard="));
  return {
    shard: spec === undefined ? undefined : parseShard(spec.slice(8)),
    extra: options.filter((arg) => !arg.startsWith("--shard=")),
  };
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

export type FastProcess = {
  readonly status: Promise<{ readonly code: number }>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
};

/** Runs the selected lane files, failing on uncaught worker errors and skipping empty shards. */
export async function runFastFiles(
  files: readonly string[],
  options: {
    repo: string;
    extra?: readonly string[];
    env?: Record<string, string>;
    stdout?: WritableStream<Uint8Array>;
    stderr?: WritableStream<Uint8Array>;
    spawn?: (args: string[]) => FastProcess;
  },
): Promise<number> {
  console.info(`Fast lane: ${files.length} test files`);
  if (!files.length) return 0;
  const args = laneArgs(files, options.extra);
  const child = options.spawn ? options.spawn(args) : new Deno.Command(
    Deno.execPath(),
    {
      args,
      cwd: options.repo,
      clearEnv: true,
      env: options.env ?? laneEnv((name) => Deno.env.get(name)),
      stdout: "piped",
      stderr: "piped",
    },
  ).spawn();
  const [status, stdoutError, stderrError] = await Promise.all([
    child.status,
    observeUnitOutput(child.stdout, options.stdout ?? Deno.stdout.writable),
    observeUnitOutput(child.stderr, options.stderr ?? Deno.stderr.writable),
  ]);
  if (stdoutError || stderrError) {
    console.error("Fast lane failed: Deno reported an uncaught worker error.");
    return status.code || 1;
  }
  return status.code;
}

async function main(args: string[]): Promise<number> {
  if (args.includes("--native-unit")) {
    console.log(nativeUnitFiles().join("\n"));
    return 0;
  }
  const repo = fromFileUrl(new URL("../../", import.meta.url));
  const { shard, extra } = laneOptions(args);
  const lane = await collectLane(repo);
  const files = shard
    ? shardFiles(lane, weights, shard.index, shard.count)
    : lane;
  if (args.includes("--list")) {
    console.log(files.join("\n"));
    return 0;
  }
  return await runFastFiles(files, { repo, extra });
}

if (import.meta.main) Deno.exit(await main(Deno.args));
