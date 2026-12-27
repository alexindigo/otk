// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { browserGrep, select } from "../../scripts/tests/selection.ts";
import { literal, nodes, parse, property } from "./syntax.ts";

/** Trail creation is private to the client owner. Views receive its model;
 * ancestry, working inventory and task partition cannot grow parallel trails. */
function parallelTrail(path: string, source: string): boolean {
  if (path.endsWith("/client/task-breadcrumbs.ts")) return false;
  for (const node of nodes(parse(source, path))) {
    // Detect the representation, not just known function names. Renaming a
    // second builder or constructing its rows in a map still violates ownership.
    if (node.type === "ObjectExpression") {
      const fields = node.properties.filter((p) => p.type === "ObjectProperty");
      const kind = fields.find((p) => property(p.key) === "kind");
      if (
        kind &&
        ["member", "ancestor", "helper"].includes(literal(kind.value) ?? "") &&
        fields.some((p) => property(p.key) === "helper") &&
        fields.some((p) => property(p.key) === "depth")
      ) return true;
    }
    if (
      node.type === "ImportDeclaration" &&
      node.specifiers.some((s) =>
        s.type === "ImportSpecifier" &&
        ["buildTrail", "createTrail", "taskBreadcrumbs"].includes(
          property(s.imported) ?? "",
        )
      ) &&
      !path.endsWith("/client/tabs.ts")
    ) return true;
    if (
      /\/components\/(?:ProjectTabs|CrumbRow|Crumb|Subagents)\.tsx$/.test(
        path,
      ) &&
      (node.type === "CallExpression" ||
        node.type === "OptionalCallExpression") &&
      ["family", "path", "working", "sessionAncestors", "runningDescendants"]
        .includes(property(node.callee) ?? "")
    ) return true;
  }
  return /(?:function|const)\s+(?:buildTrail|createTrail|groupBreadcrumbs|taskBreadcrumbs|runningDescendants)\b/
    .test(source) ||
    /(?:cachedCrumbs|cachedPath|cachedFamily|cachedWorking)\s*=\s*\[/.test(
      source,
    ) ||
    /kind:\s*"(?:member|ancestor|helper)"[^}]*\bhelper:\s*(?:true|false|!!)/
      .test(source) ||
    path.endsWith("/client/tabs.ts") &&
      /\b(?:sessionAncestors|runningDescendants|groupBreadcrumbs)\s*\(/.test(
        source,
      ) ||
    /\/components\/(?:ProjectTabs|CrumbRow|Crumb|Subagents)\.tsx$/.test(path) &&
      /\.family\(\)|\b(?:sessionAncestors|runningDescendants)\s*\(/.test(
        source,
      );
}
async function* sources(dir: string): AsyncGenerator<string> {
  for await (const file of Deno.readDir(dir)) {
    if (file.name === "tests") continue;
    const path = `${dir}/${file.name}`;
    if (file.isDirectory) yield* sources(path);
    else if (/\.tsx?$/.test(path)) yield path;
  }
}
Deno.test("trail ownership guard rejects parallel builders and accepts borrowed models", () => {
  assert(
    parallelTrail(
      "packages/client/tabs.ts",
      "cachedCrumbs = [...path, ...family]",
    ),
  );
  assert(parallelTrail("packages/ui/other.ts", "function buildTrail() {}"));
  assert(
    parallelTrail(
      "packages/ui/other.ts",
      'import { createTrail as renamed } from "@otk/client"',
    ),
  );
  assert(
    parallelTrail(
      "packages/ui/other.ts",
      'const renamed = xs.map(x => ({id:x, depth:1, helper:true, kind:"helper"}))',
    ),
  );
  assert(
    parallelTrail(
      "packages/ui/other.ts",
      'import { taskBreadcrumbs as renamed } from "@otk/client"',
    ),
  );
  assertEquals(
    parallelTrail(
      "packages/ui/other.ts",
      "const rows = model.crumbs().map(crumb => ({...crumb, first: true}))",
    ),
    false,
  );
  assert(
    parallelTrail(
      "packages/ui/components/ProjectTabs.tsx",
      "model.family().filter(active)",
    ),
  );
  assertEquals(
    parallelTrail("packages/client/tabs.ts", "cachedCrumbs = trail.crumbs"),
    false,
  );
  assert(
    parallelTrail(
      "packages/ui/components/CrumbRow.tsx",
      "model.family().filter(active)",
    ),
  );
  assert(
    parallelTrail(
      "packages/ui/components/Subagents.tsx",
      "const helpers = sessionAncestors(id, lookup)",
    ),
  );
});
Deno.test("D67 ancestry and D66 subagents have separate owners", async () => {
  const violations: string[] = [];
  for await (const path of sources("packages")) {
    if (parallelTrail(path, await Deno.readTextFile(path))) {
      violations.push(path);
    }
  }
  assertEquals(violations, []);
  const tabs = await Deno.readTextFile("packages/client/tabs.ts");
  assert(tabs.includes("const publishTrail = createTrail()"));
  const ui = await Deno.readTextFile("packages/ui/components/ProjectTabs.tsx");
  assert(!ui.includes("props.model.trail()"));
  const renderer = await Deno.readTextFile(
    "packages/ui/components/CrumbRow.tsx",
  );
  assert(renderer.includes("scrollable"));
  assert(renderer.includes("items={props.items}"));
  assert(renderer.includes("group="));
  assert(!renderer.includes("props.model.helpers"));
  const subagents = await Deno.readTextFile(
    "packages/ui/components/Subagents.tsx",
  );
  assert(subagents.includes("props.helpers"));
  assert(subagents.includes("helperRoster(helpers())"));
  assert(!subagents.includes("helperDisposition("));
  const composer = await Deno.readTextFile(
    "packages/ui/components/ComposerTakeovers.tsx",
  );
  assert(composer.includes("session.trail?.()"));
  assert(!composer.includes('item.kind === "helper"'));
  assert(!subagents.includes("sessionAncestors"));
  const work = await Deno.readTextFile("packages/ui/components/LiveWork.tsx");
  assert(!work.includes('kind === "helper"'));
});
Deno.test("D85 task chrome renders one owned crumb projection", async () => {
  const tabs = await Deno.readTextFile("packages/client/tabs.ts");
  const resources = await Deno.readTextFile(
    "packages/client/server-resources.ts",
  );
  const navigation = await Deno.readTextFile(
    "packages/client/task-navigation.ts",
  );
  const families = await Deno.readTextFile(
    "packages/client/session-families.ts",
  );
  const chrome = await Deno.readTextFile(
    "packages/ui/components/ProjectTabs.tsx",
  );
  assert(tabs.includes("const path = ancestry().path"));
  assert(tabs.includes("sources?.taskNavigation?.(path)"));
  assert(tabs.includes("standaloneRoute?.current(path)"));
  assert(resources.includes("taskNavigation?.current(path)"));
  assert(navigation.includes("orderTaskFamilies("));
  assert(families.includes("if (seen.has(id)) continue"));
  assert(chrome.includes("taskNavigation().crumbs.map(crumbFace)"));
  assert(
    chrome.includes("taskNavigation().visibleCrumbs(keys).map(crumbFace)"),
  );
  const components = [...nodes(parse(chrome, "ProjectTabs.tsx"))].filter((
    node,
  ) => node.type === "JSXOpeningElement" && property(node.name) === "CrumbRow");
  assertEquals(components.length, 1);
  assert(!/\b(?:TaskMembers|TaskTrail|currentTrail)\b/.test(chrome));
});

function clientValueImports(source: string, path: string): string[] {
  const isClient = (specifier: string | undefined) =>
    !!specifier &&
    /^(?:@otk\/client)(?:\/|$)|(?:^|\/)client\//.test(specifier);
  const imports: string[] = [];
  for (const node of nodes(parse(source, path))) {
    if (node.type === "ImportDeclaration") {
      if (
        isClient(node.source.value) && node.importKind !== "type" &&
        (!node.specifiers.length ||
          node.specifiers.some((binding) =>
            binding.type !== "ImportSpecifier" || binding.importKind !== "type"
          ))
      ) imports.push(node.source.value);
    } else if (
      node.type === "CallExpression" &&
      (node.callee.type === "Import" || property(node.callee) === "require")
    ) {
      const argument = node.arguments[0];
      const specifier = literal(argument);
      if (isClient(specifier)) imports.push(specifier!);
    } else if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      node.source &&
      isClient(node.source.value) && node.exportKind !== "type"
    ) imports.push(node.source.value);
  }
  return imports;
}

Deno.test("D85 crumb template import guard distinguishes runtime and type bindings", () => {
  const path = "packages/ui/components/Crumb.tsx";
  assertEquals(
    clientValueImports(
      `
    import type { CrumbRowItem } from "@otk/client";
    import { type ActionControl } from "../../client/commands.ts";
    import { Show } from "solid-js";
  `,
      path,
    ),
    [],
  );
  assertEquals(
    clientValueImports(
      `
    import { type CrumbRowItem, lamp as paint } from "@otk/client";
    import "../../client/tabs.ts";
    const load = () => import("@otk/client/task-navigation.ts");
    export { createTaskNavigation } from "../../client/mod.ts";
  `,
      path,
    ),
    [
      "@otk/client",
      "../../client/tabs.ts",
      "@otk/client/task-navigation.ts",
      "../../client/mod.ts",
    ],
  );
});

Deno.test("D85 both crumb templates only import client types", async () => {
  for (const file of ["Crumb.tsx", "CrumbRow.tsx"]) {
    const path = `packages/ui/components/${file}`;
    assertEquals(clientValueImports(await Deno.readTextFile(path), path), []);
  }
});
Deno.test("trail decision contract is selected by session, tab and crumb changes", async () => {
  const contract = await Deno.readTextFile(
    "tests/browser/contracts/decisions/trail.spec.ts",
  );
  const tags = [...contract.matchAll(/"(@[a-z]+)"/g)].map((m) => m[1]).join(
    " ",
  );
  for (
    const path of [
      "packages/client/tabs.ts",
      "packages/client/task-breadcrumbs.ts",
      "packages/client/session-tree.ts",
      "packages/ui/components/ProjectTabs.tsx",
      "packages/ui/components/ProjectTabs.css",
    ]
  ) {
    assert(
      new RegExp(browserGrep(select([path], [], "parent"))).test(
        tags,
      ),
      path,
    );
  }
});
