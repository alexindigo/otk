// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { literal, nodes, property } from "./syntax.ts";

const components = "packages/ui/components/";
const owner = `${components}surface/MenuItem.tsx`;
const pickerFooters = new Set([
  `${components}ProgramPicker.tsx`,
  `${components}TaskPicker.tsx`,
]);
const rowClass =
  /\botk-(?:command-menu-(?:row|button)|project-chip-menu-row)\b/;

/** Command rows, submenus and picker footer commands share the same menu item. */
export function menuItemTemplateErrors(
  files: ReadonlyMap<string, string>,
): string[] {
  const errors: string[] = [];
  for (const [path, text] of files) {
    if (path === owner || !/^(packages\/ui|web\/src)\/.*\.tsx$/.test(path)) {
      continue;
    }
    const source = new Source(text, path);
    for (const node of source.all) {
      if (node.type !== "JSXOpeningElement") continue;
      const tag = property(node.name);
      const control = tag === "button" || tag === "ActionButton" ||
        tag === "ActionSlot";
      const menuitem = node.attributes.some((attr) => {
        if (attr.type !== "JSXAttribute") return false;
        const name = property(attr.name);
        const value = attr.value?.type === "JSXExpressionContainer"
          ? attr.value.expression
          : attr.value;
        return name === "role" && /^menuitem(?:checkbox|radio)?$/.test(
              literal(value) ?? "",
            ) || (name === "class" || name === "triggerClass") &&
            !!value && [...nodes(value)].some((part) =>
              rowClass.test(literal(part) ?? "")
            );
      });
      if (menuitem || control && pickerFooters.has(path)) {
        errors.push(`${path}:${node.loc?.start.line}: use MenuItem (T10)`);
      }
    }
  }
  return errors;
}
