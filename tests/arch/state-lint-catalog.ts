// SPDX-License-Identifier: LGPL-3.0-only
import { member, type ViewSource } from "./state-lint-source.ts";
import type { t } from "./syntax.ts";

const producers = new Set([
  "packages/client/catalog-resource.ts",
  "packages/client/directory-catalogs.ts",
]);
const consumers = new Set([
  "packages/client/composer-selection.ts",
  "packages/ui/features/prompt/agents.tsx",
]);
const independent = new Set(["available", "loading", "error"]);

/** Check the catalog authority boundary, not unrelated connection availability. */
export function catalogAdmission(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
): void {
  if (producers.has(s.path)) {
    for (const n of s.all) {
      if (n.type === "ObjectExpression") {
        const keys = new Set(
          n.properties.flatMap((p) =>
            p.type === "ObjectProperty" ? [s.patternProperty(p)] : []
          ),
        );
        if (
          keys.has("available") &&
          (keys.has("value") || keys.has("loading") || keys.has("error"))
        ) emit(n, "untagged catalog state");
      } else if (
        n.type === "AssignmentExpression" && member(n.left) &&
        s.key(n.left) === "available"
      ) {
        emit(n, "independent catalog availability write");
      }
    }
  }
  if (consumers.has(s.path)) {
    for (const n of s.all) {
      const sink = n.type === "JSXOpeningElement"
        ? [
          s.attr(n, "groups"),
          s.attr(n, "when"),
          s.attr(n, "loading"),
          s.attr(n, "error"),
        ]
        : n.type === "ObjectProperty" && s.patternProperty(n) === "enabled"
        ? [n.value]
        : member(n)
        ? [n]
        : [];
      for (const expr of sink) {
        for (const part of s.flow(expr)) {
          if (!member(part) && part.type !== "Identifier") continue;
          const keys = s.ref(part)?.keys ?? [];
          if (!keys.some((k) => k === "models" || k === "agents")) continue;
          const key = keys.at(-1)!;
          if (
            independent.has(key) ||
            (n.type === "JSXOpeningElement" && key === "value")
          ) emit(part, `catalog ${key} bypass`);
        }
      }
    }
  }
}
