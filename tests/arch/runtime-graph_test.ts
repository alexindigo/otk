// SPDX-License-Identifier: LGPL-3.0-only
/** The client runtime is the shell's composition without a UI framework: its
 * whole module graph, type imports included, reaches neither Solid nor the UI
 * package, so tests and stories can build it with plain state. */
import { assertEquals } from "@std/assert";
import { dependencySpecifiers } from "./analysis.ts";

const entry = "packages/client/runtime.ts";
const solid = /^(?:npm:|jsr:)?(?:solid-js|@solidjs\/)/;

/** Walk `entry`'s imports. `read` returns a module's text (undefined when
 * absent); `packages` maps an `@otk/<name>` package to its entry module. */
export function runtimeGraphViolations(
  start: string,
  read: (path: string) => string | undefined,
  packages: ReadonlyMap<string, string>,
): string[] {
  const violations: string[] = [];
  const seen = new Set<string>();
  const queue = [start];
  const visit = (from: string, path: string) => {
    if (path.startsWith("packages/ui/")) {
      violations.push(`${from} reaches ${path}`);
    } else if (!seen.has(path)) queue.push(path);
  };
  while (queue.length) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = read(path);
    if (text === undefined) {
      violations.push(`${path} cannot be read`);
      continue;
    }
    for (const specifier of dependencySpecifiers(text)) {
      if (specifier === undefined) {
        violations.push(`${path} has a non-literal import`);
      } else if (solid.test(specifier)) {
        violations.push(`${path} imports ${specifier}`);
      } else if (specifier.startsWith(".")) {
        visit(
          path,
          new URL(specifier, `file:///${path}`).pathname.slice(1),
        );
      } else {
        const name = /^(?:jsr:)?@otk\/([\w-]+)/.exec(specifier)?.[1];
        if (name === undefined) continue;
        const target = packages.get(name);
        if (target === undefined) {
          violations.push(`${path} imports unknown package ${specifier}`);
        } else visit(path, target);
      }
    }
  }
  return violations;
}

function readSource(path: string): string | undefined {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
}

function workspacePackages(): Map<string, string> {
  const packages = new Map<string, string>();
  for (const dir of Deno.readDirSync("packages")) {
    const text = dir.isDirectory
      ? readSource(`packages/${dir.name}/deno.json`)
      : undefined;
    if (!text) continue;
    const config = JSON.parse(text) as { name?: string; exports?: unknown };
    const exported = typeof config.exports === "string"
      ? config.exports
      : (config.exports as Record<string, string> | undefined)?.["."];
    const name = /^@otk\/([\w-]+)$/.exec(config.name ?? "")?.[1];
    if (name && exported) {
      packages.set(
        name,
        new URL(exported, `file:///packages/${dir.name}/`).pathname.slice(1),
      );
    }
  }
  return packages;
}

Deno.test("the client runtime graph imports neither solid-js nor packages/ui", () => {
  assertEquals(
    runtimeGraphViolations(entry, readSource, workspacePackages()),
    [],
  );
});

Deno.test("the runtime graph check rejects Solid and UI reached at any depth", () => {
  const files = new Map([
    [entry, 'import "./a.ts";\nimport type { X } from "@otk/ui";'],
    ["packages/client/a.ts", 'export * from "./b.ts";'],
    ["packages/client/b.ts", 'import { createStore } from "solid-js";'],
    ["packages/client/c.ts", 'import "../ui/state/shell.ts";'],
    ["packages/client/d.ts", 'import "npm:@solidjs/web@2";'],
  ]);
  const packages = new Map([["ui", "packages/ui/mod.ts"]]);
  assertEquals(
    runtimeGraphViolations(entry, (path) => files.get(path), packages),
    [
      `${entry} reaches packages/ui/mod.ts`,
      "packages/client/b.ts imports solid-js",
    ],
  );
  for (const path of ["packages/client/c.ts", "packages/client/d.ts"]) {
    assertEquals(
      runtimeGraphViolations(path, (p) => files.get(p), packages).length,
      1,
      path,
    );
  }
  assertEquals(
    runtimeGraphViolations(
      "packages/client/e.ts",
      (p) =>
        p === "packages/client/e.ts" ? 'import "./missing.ts";' : undefined,
      packages,
    ),
    ["packages/client/missing.ts cannot be read"],
  );
});
