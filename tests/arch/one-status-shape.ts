// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { nodes, property } from "./syntax.ts";

export const components = "packages/ui/components/";

export function secondShape(
  path: string,
  text: string,
  owners: Readonly<Record<string, string>>,
): string[] {
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (
      node.type !== "JSXAttribute" || property(node.name) !== "class"
    ) return [];
    const classes = [...nodes(node)].flatMap((value) =>
      source.string(value)?.split(/\s+/) ?? []
    );
    return [...new Set(classes)].flatMap((name) =>
      Object.hasOwn(owners, name) && owners[name] !== path
        ? [`${path}:${node.loc!.start.line}: ${name}`]
        : []
    );
  });
}
