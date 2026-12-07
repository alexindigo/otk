// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { literal, property, type t } from "./syntax.ts";
import { outOfFlow, rules } from "./styles.ts";

const owner = "packages/client/boundaries.ts";
const rail = "packages/ui/components/DotRail.css";
const boundary = "packages/ui/components/Boundary.css";

function member(node: t.Node) {
  return node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression"
    ? node
    : undefined;
}

export function boundaryConventionErrors(
  files: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  for (const [path, text] of files) {
    const report = (rule: string) => errors.push(`${rule}: ${path}`);
    if (path.endsWith(".css")) {
      if (
        path !== rail && path !== boundary && !text.includes("radial-gradient")
      ) continue;
      for (const rule of rules(text)) {
        const { declarations, selector } = rule;
        if (path === boundary || path === rail) {
          const light = path === rail &&
            (selector.includes("otk-dot-rail-light") ||
              rule.condition.includes("@keyframes"));
          if (
            outOfFlow(declarations) ||
            [...declarations].some(([key, value]) =>
              /^(inset|top|left|right|bottom)(-|$)/.test(key) ||
              (!light && key === "translate") ||
              (!light && /calc\(\s*-\d/.test(value)) ||
              (selector === ".otk-boundary" && /^margin(?:-|$)/.test(key))
            )
          ) report("B3");
        }
        if (
          path !== rail &&
          [...declarations.values()].some((value) =>
            /radial-gradient\(circle/i.test(value) &&
            /\bspace\s+no-repeat\b/.test(value)
          )
        ) report("B4");
      }
      continue;
    }
    if (path === owner || !/\.[cm]?tsx?$/.test(path)) continue;
    if (!text.includes("boundary") && !text.includes("Boundary")) continue;
    const file = new Source(text, path);
    const comparesBoundary = (left: t.Node, right: t.Node) =>
      property(left) === "layout" && !!member(left) &&
      literal(right) === "boundary";
    const importsBoundary = path.startsWith("packages/ui/") &&
      file.tree.program.body.some((node) =>
        node.type === "ImportDeclaration" &&
        /(?:^|\/)(?:Record)?Boundary\.tsx$/.test(node.source.value)
      );
    for (const node of file.all) {
      if (
        node.type === "BinaryExpression" && /^(===?|!==?)$/.test(node.operator)
      ) {
        if (
          comparesBoundary(node.left, node.right) ||
          comparesBoundary(node.right, node.left)
        ) report("B1");
        if (
          importsBoundary &&
          ((member(node.left) && property(node.left) === "category" &&
            literal(node.right) === "compaction") ||
            (member(node.right) && property(node.right) === "category" &&
              literal(node.left) === "compaction"))
        ) report("B2");
      }
      const access = member(node);
      if (
        importsBoundary && access && (property(access) === "tone" ||
          (property(access) === "key" && member(access.object) &&
            property(access.object) === "state"))
      ) report("B2");
    }
  }
  return errors;
}
