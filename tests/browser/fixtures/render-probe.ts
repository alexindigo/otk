// SPDX-License-Identifier: LGPL-3.0-only
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { SourceMap } from "node:module";
import type { Page } from "@playwright/test";

export type ExecutionProbe = {
  kind: "component" | "compute" | "apply";
  owner: string;
  location: string;
  count: number;
};

function installProbe() {
  const sites = new WeakMap<object, string>();
  const originsByNode = new WeakMap<object, string>();
  let events: Record<string, number> | undefined;
  const stack = () => {
    const settings = Error as ErrorConstructor & { stackTraceLimit?: number };
    const previous = settings.stackTraceLimit;
    try {
      settings.stackTraceLimit = 48;
      return new Error().stack ?? "";
    } finally {
      settings.stackTraceLimit = previous;
    }
  };
  const origin = (node: object) => {
    const recorded = originsByNode.get(node);
    if (recorded) return recorded;
    const owner = (value: object) => (value as { _parent?: object })._parent;
    const origins = new Set<string>();
    for (
      let value: object | undefined = node, depth = 0;
      value && depth < 64 && origins.size < 6;
      value = owner(value), depth++
    ) {
      const site = sites.get(value);
      if (site) origins.add(site);
    }
    if (!origins.size) return stack();
    const location = [...origins].join("\n");
    originsByNode.set(node, location);
    return location;
  };
  return {
    create(node: object) {
      sites.set(node, stack());
    },
    run(kind: ExecutionProbe["kind"], node: object, name = "") {
      if (!events) return;
      const key = [kind, name, origin(node)].join("\t");
      events[key] = (events[key] ?? 0) + 1;
    },
    start() {
      events = {};
    },
    drain() {
      const result = events ?? {};
      events = {};
      return result;
    },
    stop() {
      if (!events) throw Error("Render probe was not armed");
      const result = events;
      events = undefined;
      return result;
    },
  };
}

declare global {
  var otkRenderProbe: ReturnType<typeof installProbe>;
}

let build: Promise<{ output: string; binary: string }> | undefined;

async function renderProbeBuild(): Promise<{ output: string; binary: string }> {
  const root = process.env.OTK_TEST_RUN_ROOT;
  if (!root) throw new Error("Missing test run workspace");
  const out = join(root, `render-probe-${process.pid}`);
  const source = join(import.meta.dirname!, "../../..");
  const stage = join(out, "source");
  const output = join(stage, "web/dist");
  const binary = join(out, "otk-observe");
  const tmp = join(out, "tmp");
  const env = { ...process.env, TMPDIR: tmp };
  await mkdir(stage, { recursive: true });
  await mkdir(tmp, { recursive: true });
  await promisify(execFile)("deno", [
    "run",
    "-A",
    "npm:vite@8.2.0",
    "build",
    "--config",
    "tests/browser/render-probe.vite.ts",
    // The bundle loader writes a temporary config into the read-only checkout.
    "--configLoader",
    "native",
    "--mode",
    "development",
    "--outDir",
    output,
    "--emptyOutDir",
  ], {
    cwd: source,
    env: { ...env, NODE_ENV: "production" },
    maxBuffer: 1024 * 1024,
  });
  for (
    const name of [
      "core",
      "defaults",
      "packages",
      "plugins",
      "packaging",
      "build",
      "deno.json",
      "deno.lock",
      "application.ts",
      "harness-selection.ts",
      "main.ts",
    ]
  ) {
    await cp(join(source, name), join(stage, name), {
      recursive: true,
      filter: (path) => !path.split("/").includes("node_modules"),
    });
  }
  const compile = await readFile(join(source, "scripts/compile.sh"), "utf8");
  const command = compile.slice(compile.indexOf("deno compile --frozen"));
  if (!command.includes("--include web/dist")) {
    throw Error("Cannot locate shared compile arguments");
  }
  const runner = join(out, "compile.bash");
  await writeFile(runner, `set -eu\ntarget=$1\noutput=$2\n${command}`);
  const target = process.arch === "arm64"
    ? "aarch64-unknown-linux-gnu"
    : "x86_64-unknown-linux-gnu";
  await promisify(execFile)("bash", [runner, target, binary], {
    cwd: stage,
    env,
    maxBuffer: 1024 * 1024,
  });
  return { output, binary };
}

export function preparedRenderProbe(): Promise<
  { output: string; binary: string }
> {
  return build ??= renderProbeBuild();
}

export async function attachRenderProbe(page: Page) {
  const { output } = await preparedRenderProbe();
  await page.addInitScript({
    content: `globalThis.otkRenderProbe = (${installProbe.toString()})();`,
  });
  const maps = new Map<string, SourceMap>();
  return async function resolveExecutions(
    records: Record<string, number>,
  ): Promise<ExecutionProbe[]> {
    const entries: ExecutionProbe[] = [];
    for (const [key, count] of Object.entries(records)) {
      const [kind, owner, stack] = key.split("\t");
      let location = "";
      for (const match of stack.matchAll(/\/assets\/([\w.-]+):(\d+):(\d+)/g)) {
        const [, file, line, column] = match;
        let map = maps.get(file);
        if (!map) {
          map = new SourceMap(
            JSON.parse(
              await readFile(join(output, "assets", `${file}.map`), "utf8"),
            ),
          );
          maps.set(file, map);
        }
        const entry = map.findEntry(Number(line) - 1, Number(column) - 1);
        const path = "originalSource" in entry &&
          entry.originalSource?.match(
            /(?:packages\/(?:ui|client)\/|web\/src\/)[^ ]+$/,
          )?.[0];
        if (path) {
          location = `${path}:${entry.originalLine + 1}:${
            entry.originalColumn + 1
          }`;
          break;
        }
      }
      entries.push({
        kind: kind as ExecutionProbe["kind"],
        owner,
        location,
        count,
      });
    }
    return entries;
  };
}
