// SPDX-License-Identifier: LGPL-3.0-only
import { type Rule, rules, selectorAlternatives } from "./styles.ts";

const surface = "components/surface/Surface.css";
const toasts = "components/Toasts.css";
const jump = "components/JumpToLatest.css";
const popover = "components/surface/Popover.css";
const tooltip = ".otk-popover-panel.otk-popover-tooltip";
const helpTargets = [tooltip, `${tooltip} *`];
const helpPolicy = "none !important";

// Only empty placement stacks and pieces of a control (not cards) opt out.
// A piece inherits the click behavior of the surface or control behind it.
const transparent: Readonly<Record<string, readonly string[]>> = {
  [toasts]: [".otk-toasts"],
  [jump]: [".otk-jump-slot"],
  [popover]: [".otk-popover-anchor"],
  "components/ChromeMeta.css": [".otk-meta-measure"],
  "components/EditorPlaceholder.css": [".otk-editor-placeholder-hint"],
  "components/MessageActions.css": [".otk-copy-confirmation"],
  "components/OverflowRow.css": [
    ".otk-overflow-measure",
    ".otk-overflow-compact-measure",
  ],
  "components/ScrollRegion.css": [".otk-scroll-thumb"],
  "components/SessionView.css": [".otk-viewport-range"],
  "components/TaskImages.css": [".otk-task-image-tile::after"],
  "components/Tree.css": [
    ".otk-tree-lanes",
    ".otk-tree-row>.otk-tree-junction",
    ".otk-tree-trigger-slot",
    ".otk-tree-row.is-gap",
    ".otk-tree-row.has-span-trigger>.otk-tree-frame",
    ".otk-tree-branch-turn",
  ],
  "components/VirtualList.css": [
    ".otk-virtual-space",
    ".otk-virtual-measure",
    ".otk-virtual-inline",
  ],
  "terminal/ghostty/surface.css": [".otk-ghostty-type-probe"],
};

const hitOwners = [
  [surface, ".otk-surface"],
  [toasts, ".otk-toasts-more"],
  [jump, ".otk-jump-slot>.otk-icon-button"],
] as const;

export function surfaceHitErrors(files: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  const sheets = new Map<string, Rule[]>();
  for (const [path, text] of files) {
    if (!path.endsWith(".css")) continue;
    const file = path.replace(/^packages\/ui\//, "");
    const sheet = rules(text);
    sheets.set(file, sheet);
    for (const { selector, declarations } of sheet) {
      if (!declarations.has("pointer-events")) continue;
      const value = declarations.get("pointer-events")!;
      if (
        file === popover && helpTargets.includes(selector) &&
        value === helpPolicy
      ) continue;
      if (value === "auto" || value === "auto !important") continue;
      if (
        file === "components/ScrollRegion.css" &&
        selector === ".otk-scroll-track" &&
        value === "var(--scroll-track-pointer-events,inherit)"
      ) continue;
      for (const branch of selectorAlternatives(selector)) {
        if (value === "none" && transparent[file]?.includes(branch)) continue;
        errors.push(`${file}: ${branch} must not bypass surface hit testing`);
      }
    }
  }
  for (const [file, selector] of hitOwners) {
    if (!sheets.has(file)) continue;
    if (
      !sheets.get(file)!.some((rule) =>
        !rule.condition && rule.selector === selector &&
        rule.declarations.get("pointer-events") === "auto"
      )
    ) errors.push(`${file}: ${selector} must own its whole painted box`);
  }
  const helpSheet = sheets.get(popover);
  if (helpSheet) {
    for (const selector of helpTargets) {
      if (
        !helpSheet.some((rule) =>
          !rule.condition && rule.selector === selector &&
          rule.declarations.get("pointer-events") === helpPolicy
        )
      ) errors.push(`${popover}: ${selector} must pass pointer hits through`);
    }
  }
  return errors;
}
