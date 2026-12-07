// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { property } from "./syntax.ts";

const owner = "packages/ui/components/SearchField.tsx";

export function searchFieldTemplateErrors(
  files: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  for (const [path, text] of files) {
    if (path === owner || !/^(packages\/ui|web\/src)\/.*\.tsx$/.test(path)) {
      continue;
    }
    const source = new Source(text, path);
    for (const node of source.all) {
      if (
        node.type !== "JSXOpeningElement" || property(node.name) !== "input"
      ) {
        continue;
      }
      const type = source.string(source.attr(node, "type"));
      const name = source.string(source.attr(node, "name"));
      if (type === "search" || name === "command-search") {
        errors.push(`${path}:${node.loc?.start.line}: use SearchField (T27)`);
      }
    }
  }
  return errors;
}
