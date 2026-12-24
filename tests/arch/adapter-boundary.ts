// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path/posix";
import { sourceInventory } from "./analysis.ts";
import { literal, nodes, parse, type t } from "./syntax.ts";

type PathClass = "adapter" | "shared" | "ignored";
type Rule = "import" | "name" | "adapter-import";
type Example = { line: number; text: string };
type SourceLeak = { rule: Rule; count: number; examples: Example[] };
type FoundLeak = SourceLeak & { path: string };
export type BaselineEntry = Pick<FoundLeak, "path" | "rule" | "count">;
type Comparison = {
  newLeaks: (FoundLeak & { baselineCount: number })[];
  stale: (BaselineEntry & { baselineCount: number })[];
};

const ignoredDirectories = new Set([
  ".git",
  ".test-state",
  "build",
  "dist",
  "generated",
  "node_modules",
  "playwright-report",
  "test-results",
  "tmp",
  "vendor",
]);
const guardFiles = new Set([
  "tests/arch/adapter-boundary.ts",
  "tests/arch/adapter-boundary_test.ts",
  "tests/arch/adapter-boundary-baseline.ts",
  "scripts/tests/adapter-boundary-baseline.ts",
]);
const adapterDirectory = /^packages\/harness-[^/]+\//;
const adapterPackage = /^@otk\/harness-[^/]+(?:\/|$)/;
const adapterName =
  /opencode|open-code|antigravity|\bagy\b|agyv\d|opcv\d|claude|codex|ohmypi|oh-my-pi/i;
const rules: readonly Rule[] = ["import", "name", "adapter-import"];

/** Draft 9 P7(d): listed files are name-exempt; add only with the top session's plan approval. */
export const legacyModuleFiles: readonly string[] = [];

export async function missingLegacyModules(
  paths = legacyModuleFiles,
  root = new URL("../../", import.meta.url),
): Promise<string[]> {
  const missing: string[] = [];
  for (const path of paths) {
    try {
      if (!(await Deno.stat(new URL(path, root))).isFile) missing.push(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      missing.push(path);
    }
  }
  return missing;
}

export function classifyPath(path: string): PathClass {
  const segments = path.split("/");
  const file = segments.pop()!;
  if (
    // Contract addendum 1: separate distribution tools may name adapters.
    path.startsWith("tools/") ||
    !/\.(?:ts|tsx|js|mjs)$/.test(file) ||
    /[._-]generated\.(?:ts|tsx|js|mjs)$/.test(file) ||
    segments.some(ignoredDirectories.has, ignoredDirectories) ||
    guardFiles.has(path)
  ) return "ignored";
  return adapterDirectory.test(path) ? "adapter" : "shared";
}

type InventoryIO = {
  sourceInventory: typeof sourceInventory;
  readDir: (path: URL) => AsyncIterable<Deno.DirEntry>;
  readTextFile: (path: URL) => Promise<string>;
};

export async function boundaryInventory(
  root = new URL("../../", import.meta.url),
  io: InventoryIO = {
    sourceInventory,
    readDir: Deno.readDir,
    readTextFile: Deno.readTextFile,
  },
): Promise<Map<string, string>> {
  const inventory = await io.sourceInventory({ root, tests: true });
  // The common inventory skips tests/arch, all of web outside web/src,
  // other top-level directories, and most root files.
  const directories = ["tests/arch/"];
  for await (const entry of io.readDir(root)) {
    const url = new URL(encodeURIComponent(entry.name), root);
    if (entry.isDirectory) {
      if (
        entry.name !== "packages" && entry.name !== "core" &&
        entry.name !== "tests" && !ignoredDirectories.has(entry.name)
      ) directories.push(url.href.slice(root.href.length) + "/");
    } else if (
      entry.isFile && classifyPath(entry.name) === "shared" &&
      !inventory.has(entry.name)
    ) {
      inventory.set(entry.name, await io.readTextFile(url));
    }
  }
  const supplement = await io.sourceInventory({
    root,
    tests: true,
    directories: directories.sort(),
  });
  for (const [path, text] of supplement) inventory.set(path, text);
  for (const path of inventory.keys()) {
    if (classifyPath(path) === "ignored") inventory.delete(path);
  }
  return inventory;
}

function moduleSpecifier(node: t.Node): t.Node | undefined {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "ImportExpression":
      return node.source ?? undefined;
    case "CallExpression":
      if (node.callee.type === "Import") return node.arguments[0];
      break;
    case "TSImportType":
      return node.argument;
    case "TSExternalModuleReference":
      return node.expression;
  }
}

function nameText(node: t.Node): string | undefined {
  switch (node.type) {
    case "Identifier":
    case "JSXIdentifier":
      return node.name;
    case "StringLiteral":
    case "DirectiveLiteral":
    case "JSXText":
      return node.value;
    case "TemplateElement":
      return node.value.cooked ?? node.value.raw;
  }
}

function isSharedPackageImport(path: string, target: string): boolean {
  const name = /^\.\.?\//.test(target)
    ? /^packages\/([^/]+)(?:\/|$)/.exec(join(dirname(path), target))?.[1]
    : /^(?:jsr:)?@otk\/([\w-]+)(?:[\/@]|$)/.exec(target)?.[1];
  return name !== undefined && !/^harness-.+/.test(name) &&
    name !== "contract" && name !== "adapter" &&
    name !== "json" && name !== "opencode-family";
}

export function scanSource(
  path: string,
  text: string,
  legacy = legacyModuleFiles,
): SourceLeak[] {
  const pathClass = classifyPath(path);
  if (pathClass === "ignored") return [];
  const countedSpecifiers = new Set<t.Node>();
  const matches: Record<Rule, SourceLeak> = {
    import: { rule: "import", count: 0, examples: [] },
    name: { rule: "name", count: 0, examples: [] },
    "adapter-import": { rule: "adapter-import", count: 0, examples: [] },
  };
  for (const node of nodes(parse(text, path))) {
    const specifier = moduleSpecifier(node);
    const target = literal(specifier);
    let match = node;
    let rule: Rule;
    if (pathClass === "adapter") {
      if (!specifier || !target || !isSharedPackageImport(path, target)) {
        continue;
      }
      rule = "adapter-import";
      match = specifier;
    } else if (
      specifier && target && (adapterPackage.test(target) ||
        /^\.\.?\//.test(target) &&
          adapterDirectory.test(join(dirname(path), target)))
    ) {
      rule = "import";
      match = specifier;
      countedSpecifiers.add(specifier);
      if (specifier.type === "TemplateLiteral") {
        for (const quasi of specifier.quasis) countedSpecifiers.add(quasi);
      }
    } else {
      if (
        legacy.includes(path) || countedSpecifiers.has(node) ||
        !adapterName.test(nameText(node) ?? "")
      ) {
        continue;
      }
      rule = "name";
    }
    const leak = matches[rule];
    leak.count++;
    if (leak.examples.length < 5 && match.loc) {
      leak.examples.push({
        line: match.loc.start.line,
        text: text.slice(match.start!, match.end!),
      });
    }
  }
  const found: SourceLeak[] = [];
  for (const rule of rules) {
    if (matches[rule].count) found.push(matches[rule]);
  }
  return found;
}

export function collectLeaks(
  inventory: ReadonlyMap<string, string>,
): FoundLeak[] {
  const found: FoundLeak[] = [];
  for (const path of [...inventory.keys()].sort()) {
    for (const leak of scanSource(path, inventory.get(path)!)) {
      found.push({ path, ...leak });
    }
  }
  return found;
}

function leakKey({ path, rule }: BaselineEntry): string {
  return `${path}\0${rule}`;
}

export function compareWithBaseline(
  found: readonly FoundLeak[],
  baseline: readonly BaselineEntry[],
): Comparison {
  const actual = new Map<string, FoundLeak>();
  const expected = new Map<string, BaselineEntry>();
  for (const row of found) actual.set(leakKey(row), row);
  for (const row of baseline) expected.set(leakKey(row), row);

  const result: Comparison = { newLeaks: [], stale: [] };
  for (
    const key of [...new Set([...actual.keys(), ...expected.keys()])].sort()
  ) {
    const current = actual.get(key);
    const old = expected.get(key);
    const count = current?.count ?? 0;
    const baselineCount = old?.count ?? 0;
    if (current && count > baselineCount) {
      result.newLeaks.push({ ...current, baselineCount });
    } else if (old && count < baselineCount) {
      result.stale.push({
        path: old.path,
        rule: old.rule,
        count,
        baselineCount,
      });
    }
  }
  return result;
}

export function formatBoundaryFailures(
  { newLeaks, stale }: Comparison,
): string[] {
  const messages: string[] = [];
  for (const { path, rule, count, baselineCount, examples } of newLeaks) {
    const correction = rule === "adapter-import"
      ? "adapters may only import the contracts, JSON parser and their family library from shared packages"
      : "adapter-specific code outside adapter packages; move it behind the adapter contract";
    messages.push(
      `${path} (${rule}): found ${count}, baseline ${baselineCount}; ${correction}`,
    );
    for (const { line, text } of examples) {
      messages.push(`  ${path}:${line}: ${text.replaceAll("\n", "\\n")}`);
    }
  }
  for (const { path, rule, count, baselineCount } of stale) {
    messages.push(
      `${path} (${rule}): found ${count}, baseline ${baselineCount}; leak removed; lower the baseline: run \`deno run --allow-read scripts/tests/adapter-boundary-baseline.ts\``,
    );
  }
  return messages;
}
