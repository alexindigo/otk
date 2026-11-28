// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property } from "./syntax.ts";
import { actionControls } from "./action-controls_test.ts";

function missingHelp(path: string, text: string): string[] {
  const src = new Source(text, path);
  const controls = new Set(actionControls(path, text));
  return src.all.flatMap((node) => {
    if (node.type !== "JSXOpeningElement") return [];
    const line = node.loc!.start.line;
    const tag = property(node.name);
    const role = src.string(src.attr(node, "role"));
    const type = src.string(src.attr(node, "type"));
    const className = src.string(src.attr(node, "class"));
    const observesClick =
      // Audit excludes whole-surface focus/idle tracking and text entry.
      path.endsWith("/shell/Shell.tsx") && tag === "div" &&
        className === "otk-app" ||
      path.endsWith("/Prompt.tsx") && tag === "ScrollRegion" ||
      // These are not hit targets: they stop propagation or observe a child's action.
      path.endsWith("/TitleEditor.tsx") && tag === "span" &&
        className === "otk-title-editor" ||
      path.endsWith("/ListRow.tsx") && tag === "div" &&
        className === "otk-list-row-feedback" ||
      path.endsWith("/surface/Popover.tsx") && tag === "div" &&
        !!src.attr(node, "popover");
    const clickable = controls.has(line) ||
      tag === "a" || tag === "summary" ||
      tag === "input" && ["checkbox", "radio", "range"].includes(type ?? "") ||
      ["option", "switch", "scrollbar", "slider", "treeitem"].includes(
        role ?? "",
      ) ||
      role === "separator" && src.attr(node, "tabindex") ||
      tag !== undefined && /^[a-z]/.test(tag) && src.attr(node, "onClick") &&
        !observesClick;
    if (!clickable) return [];
    // N01: Previous sibling is removed by 2.171.
    // N02: Next sibling is removed by 2.171.
    const click = src.value(src.attr(node, "onClick"));
    if (
      path === "packages/ui/components/SubagentBar.tsx" && tag === "button" &&
      click?.start != null && click.end != null &&
      /^\(\) => void (previous|next)\(\)$/.test(
        text.slice(click.start, click.end),
      )
    ) return [];
    const component = src.imported(node.name);
    const sharedControl = component?.name === "default" &&
        component.module.endsWith("/Checkbox.tsx") ||
      component?.name === "SettingsToggle" &&
        component.module.endsWith("/PreferenceControls.tsx");
    const binding = sharedControl && !!src.attr(node, "tooltip") ||
      node.attributes.some((attr) => {
        if (attr.type !== "JSXSpreadAttribute") return false;
        const call = attr.argument;
        if (call.type !== "CallExpression" || !call.arguments.length) {
          return false;
        }
        const imported = src.imported(call.callee);
        return imported?.name === "tooltip" &&
          imported.module.endsWith("/tooltip.ts");
      });
    return [
      ...(!binding
        ? [`${line}: ${tag ?? role} missing shared tooltip binding`]
        : []),
      ...(src.attr(node, "title")
        ? [`${line}: ${tag ?? role} has native action title`]
        : []),
    ];
  });
}

Deno.test("native action controls use the shared tooltip binding", async () => {
  const failures: string[] = [];
  for (const [path, text] of await productionSources()) {
    if (!/^(packages\/ui|web\/src)\/.*\.tsx$/.test(path)) continue;
    failures.push(
      ...missingHelp(path, text).map((failure) => `${path}:${failure}`),
    );
  }
  assertEquals(failures, []);
});

Deno.test("names, native titles, and arbitrary ARIA associations cannot bypass tooltip ownership", () => {
  assertEquals(
    missingHelp(
      "sample.tsx",
      `
    <button>Prev</button>;
    <button aria-label="Edit" />;
    <button title="Next">Next</button>;
    <a href="/" aria-describedby="missing">Home</a>;
    <div onClick={() => go()}>Go</div>;
  `,
    ).length,
    6,
  );
  assertEquals(
    missingHelp(
      "sample.tsx",
      `
    import { tooltip as help } from "./tooltip.ts";
    <button {...help("Home - open the start page.")}>Home</button>;
  `,
    ),
    [],
  );
});
