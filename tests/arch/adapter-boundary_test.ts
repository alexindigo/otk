// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { renderBoundaryBaseline } from "../../scripts/tests/adapter-boundary-baseline.ts";
import { adapterBoundaryBaseline } from "./adapter-boundary-baseline.ts";
import {
  type BaselineEntry,
  boundaryInventory,
  classifyPath,
  collectLeaks,
  compareWithBaseline,
  formatBoundaryFailures,
  scanSource,
} from "./adapter-boundary.ts";

Deno.test("adapter boundary unit: classify repository paths", function testPaths() {
  for (
    const [path, expected] of [
      ["packages/harness-opencode-v1/x.ts", "adapter"],
      ["packages/harness-oh-my-pi/tests/x.ts", "adapter"],
      ["packages/harness/x.ts", "shared"],
      ["harness-selection.ts", "shared"],
      ["scripts/run.js", "shared"],
      ["web/vite.config.ts", "shared"],
      ["tests/arch/deps_test.ts", "shared"],
      ["tests/docker/run.mjs", "shared"],
      ["tests/fixtures/component.tsx", "shared"],
      ["tests/fixtures/payload.json", "ignored"],
      ["README.md", "ignored"],
      ["node_modules/dependency/x.ts", "ignored"],
      ["tests/browser/node_modules/x.js", "ignored"],
      ["packages/ui/vendor/x.js", "ignored"],
      ["web/dist/bundle.js", "ignored"],
      ["build/bundle.js", "ignored"],
      [".git/hooks/x.js", "ignored"],
      ["packages/ui/generated/x.ts", "ignored"],
      ["packages/ui/x.generated.ts", "ignored"],
      ["tests/arch/adapter-boundary.ts", "ignored"],
      ["tests/arch/adapter-boundary_test.ts", "ignored"],
      ["tests/arch/adapter-boundary-baseline.ts", "ignored"],
      ["scripts/tests/adapter-boundary-baseline.ts", "ignored"],
    ] as const
  ) {
    assertEquals(classifyPath(path), expected, path);
  }
});

Deno.test("adapter boundary unit: scan names as syntax, not comments", function testNames() {
  const path = "core/example.tsx";
  for (
    const [source, count] of [
      ["// opencode\n/* claude */", 0],
      ['const x = "opencode";', 1],
      ["type OpencodeV1Config = {};", 1],
      ["const x = `open-code ${value} Antigravity`;", 2],
      ["const x = <div>OpenCode</div>;", 1],
      ["const x = <Codex />;", 1],
      ['const x = { Claude: "ohmypi oh-my-pi" };', 2],
      ['const x = "run AGY now";', 1],
      ['const x = "agyrate";', 0],
      ['const x = "agyv2"; const y = "opcv13";', 2],
    ] as const
  ) {
    const found = scanSource(path, source);
    assertEquals(
      found.map(function summarize({ rule, count }) {
        return { rule, count };
      }),
      count ? [{ rule: "name", count }] : [],
      source,
    );
  }
  assertEquals(scanSource("core/example.ts", '\nconst x = "opencode";'), [
    { rule: "name", count: 1, examples: [{ line: 2, text: '"opencode"' }] },
  ]);
});

Deno.test("adapter boundary unit: scan import forms and exclude specifier name duplicates", function testImports() {
  for (
    const [source, expected] of [
      ['import { x } from "@otk/harness-opencode-v1";', ["import"]],
      ['import { x } from "@otk/harness";', []],
      ['import type { X } from "../harness-opencode-docker/x.ts";', ["import"]],
      ['export { x } from "@otk/harness-unbranded";', ["import"]],
      ['export * from "@otk/harness-opencode-v1/subpath";', ["import"]],
      ['const x = import("@otk/harness-opencode-v1");', ["import"]],
      ["const x = import(`@otk/harness-opencode-v1`);", ["import"]],
      ['type T = import("@otk/harness-opencode-v1").X;', ["import"]],
      ['import X = require("@otk/harness-opencode-v1");', ["import"]],
      ['import "../harness/x.ts";', []],
      ['import "./nested/harness-opencode-v1/x.ts";', ["name"]],
      ['import "../harness-/x.ts";', []],
      ['import "@otk/harness-";', []],
      ['const x = "@otk/harness-opencode-v1";', ["name"]],
      ['import { OpenCode as X } from "@otk/harness-opencode-v1";', [
        "import",
        "name",
      ]],
    ] as const
  ) {
    const found = scanSource("packages/client/source.ts", source);
    assertEquals(
      found.map(function summarize({ rule, count }) {
        assertEquals(count, 1, source);
        return rule;
      }),
      [...expected],
      source,
    );
  }
});

Deno.test("adapter boundary unit: inventory includes the root selector import and supplemental roots", async function testInventory() {
  const root = new URL("file:///fixture/");
  const source = '\n\n\nimport { harnessDb } from "@otk/harness-opencode-v1";';
  const directories = ["scripts", "web", "tests", "packages", "core"];
  const rootFiles = ["main.ts", "harness-selection.ts", "README.md"];
  const calls: (string[] | undefined)[] = [];
  const files = await boundaryInventory(root, {
    async *readDir(url) {
      assertEquals(url.href, root.href);
      for (const name of directories) {
        yield { name, isDirectory: true, isFile: false, isSymlink: false };
      }
      for (const name of rootFiles) {
        yield { name, isDirectory: false, isFile: true, isSymlink: false };
      }
    },
    readTextFile(url) {
      assertEquals(url.href, new URL("harness-selection.ts", root).href);
      return Promise.resolve(source);
    },
    sourceInventory({ root: inventoryRoot, tests, directories } = {}) {
      assertEquals(inventoryRoot, root);
      assertEquals(tests, true);
      calls.push(directories);
      return Promise.resolve(
        new Map(
          directories
            ? [
              ["scripts/run.ts", ""],
              ["scripts/tests/adapter-boundary-baseline.ts", ""],
              ["tests/arch/fixture_test.ts", ""],
              ["tests/arch/adapter-boundary_test.ts", ""],
              ["web/src/main.ts", ""],
              ["web/vite.config.ts", ""],
            ]
            : [
              ["main.ts", ""],
              ["web/src/main.ts", ""],
              ["packages/harness-opencode-v1/mod.ts", ""],
              ["packages/harness/mod.ts", ""],
            ],
        ),
      );
    },
  });
  assertEquals(calls, [undefined, ["scripts/", "tests/arch/", "web/"]]);
  assertEquals([...files.keys()].sort(), [
    "harness-selection.ts",
    "main.ts",
    "packages/harness/mod.ts",
    "scripts/run.ts",
    "tests/arch/fixture_test.ts",
    "web/src/main.ts",
    "web/vite.config.ts",
  ]);
  assertEquals(collectLeaks(files), [{
    path: "harness-selection.ts",
    rule: "import",
    count: 1,
    examples: [{ line: 4, text: '"@otk/harness-opencode-v1"' }],
  }]);
});

Deno.test("adapter boundary unit: collect sorted counts and cap examples", function testCollection() {
  const found = collectLeaks(
    new Map([
      ["z.ts", '"open-code";\n'.repeat(7)],
      ["a.ts", 'import "@otk/harness-new";\nconst x = "claude";'],
      ["b.ts", "// codex"],
    ]),
  );
  assertEquals(
    found.map(function summarize({ path, rule, count }) {
      return { path, rule, count };
    }),
    [
      { path: "a.ts", rule: "import", count: 1 },
      { path: "a.ts", rule: "name", count: 1 },
      { path: "z.ts", rule: "name", count: 7 },
    ],
  );
  assertEquals(
    found[2].examples,
    [1, 2, 3, 4, 5].map(function example(line) {
      return { line, text: '"open-code"' };
    }),
  );
});

Deno.test("adapter boundary unit: compare additions, increases, decreases, removals and equality", function testRatchet() {
  const baseline: BaselineEntry[] = [
    { path: "removed.ts", rule: "name", count: 1 },
    { path: "changed.ts", rule: "name", count: 2 },
    { path: "equal.ts", rule: "name", count: 1 },
    { path: "changed.ts", rule: "import", count: 1 },
  ];
  const found = collectLeaks(
    new Map([
      ["new.ts", '"opencode";'],
      ["equal.ts", '"codex";'],
      [
        "changed.ts",
        'import "@otk/harness-a";\nimport "@otk/harness-b";\n"agy";',
      ],
    ]),
  );
  const result = compareWithBaseline(found, baseline);
  assertEquals(result, {
    newLeaks: [
      { ...found[0], baselineCount: 1 },
      { ...found[3], baselineCount: 0 },
    ],
    stale: [
      { path: "changed.ts", rule: "name", count: 1, baselineCount: 2 },
      { path: "removed.ts", rule: "name", count: 0, baselineCount: 1 },
    ],
  });
  assertEquals(formatBoundaryFailures(result), [
    "changed.ts (import): found 2, baseline 1; adapter-specific code outside adapter packages; move it behind the adapter contract",
    '  changed.ts:1: "@otk/harness-a"',
    '  changed.ts:2: "@otk/harness-b"',
    "new.ts (name): found 1, baseline 0; adapter-specific code outside adapter packages; move it behind the adapter contract",
    '  new.ts:1: "opencode"',
    "changed.ts (name): found 1, baseline 2; leak removed; lower the baseline: run `deno run --allow-read scripts/tests/adapter-boundary-baseline.ts`",
    "removed.ts (name): found 0, baseline 1; leak removed; lower the baseline: run `deno run --allow-read scripts/tests/adapter-boundary-baseline.ts`",
  ]);
  assertEquals(compareWithBaseline(found, found), { newLeaks: [], stale: [] });
});

Deno.test("adapter boundary unit: render deterministic counts without match locations", function testBaselineOutput() {
  const found = collectLeaks(
    new Map([
      ["z.ts", '\n"agy";'],
      ['a".ts', 'import "@otk/harness-new";'],
    ]),
  );
  assertEquals(renderBoundaryBaseline(found).split("\n").slice(8), [
    "export const adapterBoundaryBaseline: readonly BaselineEntry[] = [",
    '  { path: "a\\".ts", rule: "import", count: 1 },',
    '  { path: "z.ts", rule: "name", count: 1 },',
    "];",
    "",
  ]);
});

Deno.test("adapter boundary repository: no new leaks or stale baseline", async function testRepository() {
  const found = collectLeaks(await boundaryInventory());
  const failures = formatBoundaryFailures(
    compareWithBaseline(found, adapterBoundaryBaseline),
  );
  if (failures.length) throw new Error(`\n${failures.join("\n")}`);
});
