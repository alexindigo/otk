// SPDX-License-Identifier: LGPL-3.0-only
import { cssTree, rules, selectorAlternatives } from "./styles.ts";

// Outside the primitive, a selection-state selector may control layout (e.g.
// compact step labels), but cannot supply its own choice paint. Vertical
// composites with their own icon/row paint must declare that orientation.
const state =
  /\.(?:(?:is-|otk-)?selected|(?:is-)?active|is-on)\b|\[(?:aria-(?:selected|current|pressed)|data-(?:selected|active|on))\b/;
const paint =
  /^(?:(?:-webkit-)?(?:color|background|border|box-shadow|text-decoration|outline|fill|stroke|opacity|content)(?:-|$))/;
// Existing vertical composites: choice artwork/editor and list-level card
// background are not horizontal selection paint. Match their owner and sink,
// not the whole stylesheet, so other selectors in it still get checked.
const verticalComposite = new Map([
  [
    "packages/ui/components/WorkPanelView.css",
    /^\.otk-work-run:is\(\.is-selected,:hover\)$/,
  ],
  [
    "packages/ui/components/ChoiceFrame.css",
    /^\.otk-choice-frame\.is-selected(?:\[data-otk-selection\]| \.otk-choice-(?:label|mark-slot|mark>(?:rect|path)|editor))$/,
  ],
  [
    "packages/ui/components/ListPicker.css",
    /^\.otk-picker-content\.is-compact \.otk-picker-row\.is-selected$/,
  ],
]);

const primitive = new Set([
  ":root .otk-toggle.is-on",
  "[data-otk-selection].is-selected",
  ":root [data-otk-selection=vertical].is-selected::before",
  ":root [data-otk-selection=horizontal].is-selected::after",
]);

function positivelyVertical(selector: string): boolean {
  return selectorAlternatives(selector).every((branch) => {
    const parsed = cssTree.parse(branch, { context: "selector" });
    if (parsed.type !== "Selector") return false;
    let vertical = false;
    for (const node of parsed.children.toArray()) {
      if (node.type === "Combinator") vertical = false;
      if (node.type !== "AttributeSelector" || node.matcher !== "=") continue;
      const value = node.value?.type === "String"
        ? node.value.value
        : node.value?.name;
      if (node.name.name === "role" && value === "tab") return false;
      if (node.name.name === "data-otk-selection") {
        if (value === "horizontal") return false;
        if (value === "vertical") vertical = true;
      }
    }
    return vertical;
  });
}

export function horizontalSelectionPaint(path: string, css: string): string[] {
  return rules(css).flatMap(({ selector, declarations }) => {
    if (path === "packages/ui/theme.css" && primitive.has(selector)) return [];
    if (
      !state.test(selector) ||
      ![...declarations.keys()].some((property) => paint.test(property))
    ) return [];
    if (verticalComposite.get(path)?.test(selector)) return [];
    if (
      !/horizontal|\[role=tab\]/.test(selector) && positivelyVertical(selector)
    ) return [];
    return [selector];
  });
}
