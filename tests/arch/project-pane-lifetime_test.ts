// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nodes, parse, property, type t } from "./syntax.ts";

// ProjectSessions calls onRows during disposal. Enforce its known lifetime
// boundary, rather than guessing whether arbitrary JSX callbacks escape.
function discoveredOutsideProjectScope(source: string): number {
  const parents = new Map<t.Node, t.Node>();
  const elements = [...nodes(parse(source), (child, parent) => {
    parents.set(child, parent);
  })];
  return elements.filter((node) => {
    if (
      node.type !== "JSXOpeningElement" ||
      property(node.name) !== "DiscoveredPage"
    ) return false;
    for (let parent = parents.get(node); parent; parent = parents.get(parent)) {
      if (
        parent.type === "JSXElement" &&
        property(parent.openingElement.name) === "ProjectPaneScope"
      ) {
        return false;
      }
    }
    return true;
  }).length;
}

Deno.test("Discovered receives a checkout value that survives onRows cleanup", async () => {
  assertEquals(
    discoveredOutsideProjectScope(`
      <Show when={project()}>{(owner) =>
        <DiscoveredPage onRows={(keys) => visibleRows(owner(), keys)} />
      }</Show>
    `),
    1,
  );
  assertEquals(
    discoveredOutsideProjectScope(`
      <ProjectPaneScope when={project()}>{(owner) =>
        <DiscoveredPage onRows={(keys) => visibleRows(owner, keys)} />
      }</ProjectPaneScope>
    `),
    0,
  );
  assertEquals(
    discoveredOutsideProjectScope(
      await Deno.readTextFile(
        new URL("../../packages/ui/shell/Shell.tsx", import.meta.url),
      ),
    ),
    0,
  );
});
