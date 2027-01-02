// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";
import { Source } from "../../../tests/arch/analysis.ts";
import { rules } from "../../../tests/arch/styles.ts";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("SearchField owns both frames without consumer-named classes", async () => {
  const source = await read("SearchField.tsx");
  assertStringIncludes(
    source,
    'import "./SearchField.css" with { type: "text" };',
  );
  assertNotMatch(source, /otk-(?:session|picker)-search/);
  assertMatch(source, /surface\?: "ghost" \| "bordered"/);
  assertMatch(source, /class\?: string/);
  assertStringIncludes(source, 'class="otk-search-field-input"');
  assertStringIncludes(source, 'props.surface === "bordered"');
  assertEquals(source.match(/props\.class/g)?.length, 2);
  const css = rules(await read("SearchField.css"));
  const declaration = (selector: string, key: string) =>
    css.find((rule) => rule.selector === selector)?.declarations.get(key);
  assertEquals(
    declaration(".otk-search-field-panel", "--control-height"),
    "var(--row-compact)",
  );
  assertEquals(
    declaration(".otk-search-field-panel.is-bordered", "background"),
    "var(--otk-surface)",
  );
  assertEquals(
    declaration(".otk-search-field-picker", "block-size"),
    "var(--form-control-size)",
  );
  assertEquals(
    declaration(
      ".otk-search-field-picker:has(.otk-search-field-input:focus-visible)",
      "outline",
    ),
    "2px solid var(--otk-focus)",
  );
  assertEquals(
    declaration(".otk-search-field-icon", "inline-size"),
    "var(--icon-compact)",
  );
});

Deno.test("search consumers keep placement hooks but no input or icon rules", async () => {
  const sessions = await read("ProjectSessions.tsx");
  assertStringIncludes(sessions, 'class="otk-session-search"');
  assertStringIncludes(sessions, 'surface={props.map ? "bordered" : "ghost"}');
  assertStringIncludes(
    await read("ListPicker.tsx"),
    'class="otk-picker-search"',
  );
  const sessionsCss = rules(await read("ProjectSessions.css"));
  assert(
    !sessionsCss.some((rule) =>
      /\binput\b|otk-session-search-icon/.test(rule.selector)
    ),
  );
  for (
    const rule of sessionsCss.filter((rule) =>
      rule.selector.includes(".otk-session-search")
    )
  ) {
    assert(
      [...rule.declarations.keys()].every((key) =>
        ["flex", "flex-basis", "min-inline-size", "order"].includes(key)
      ),
    );
  }
  assertNotMatch(await read("ListPicker.css"), /otk-picker-search/);
});

Deno.test("ServerIdentity chooses semantic elements and owns its shared face", async () => {
  const source = await read("ServerIdentity.tsx");
  assertStringIncludes(
    source,
    'import "./ServerIdentity.css" with { type: "text" };',
  );
  assertNotMatch(source, /variant|otk-(?:connection|server-check|settings)/);
  for (
    const contract of [
      'element?: "div" | "header"',
      'heading?: "span" | "h2" | "h3"',
      'layout?: "row" | "subgrid"',
      'props.onOpen ? "button" : props.element ?? "div"',
      'props.heading ?? "span"',
      'data-layout={props.layout ?? "row"}',
      '"otk-server-identity", props.class',
      "props.labelClass",
    ]
  ) assertStringIncludes(source, contract);
  const css = rules(await read("ServerIdentity.css"));
  assert(
    css.some((rule) =>
      rule.selector.replaceAll('"', "") ===
        ".otk-server-identity[data-layout=subgrid]" &&
      rule.declarations.get("grid-template-columns") === "subgrid"
    ),
  );
  assert(
    css.some((rule) =>
      rule.selector === ".otk-server-label" &&
      rule.declarations.get("text-overflow") === "ellipsis"
    ),
  );
  for (const host of ["ConnectionBadge", "ServerCheck", "Settings"]) {
    const caller = new Source(await read(`${host}.tsx`));
    assert(
      caller.all.some((node) =>
        node.type === "JSXOpeningElement" &&
        caller.name(node.name) === "ServerIdentity" &&
        caller.string(caller.attr(node, "layout")) ===
          (host === "Settings" ? "row" : "subgrid") &&
        caller.string(caller.attr(node, "heading")) ===
          (host === "Settings" ? "h2" : host === "ServerCheck" ? "h3" : "span")
      ),
    );
    assertNotMatch(
      await read(`${host}.css`),
      /otk-server-(?:identity|label)|otk-server-check-head h3|otk-sidecar-card(?: > header| h2)/,
    );
  }
});

Deno.test("ServerIdentity subgrid retains inherited parent gutters", async () => {
  const css = rules(await read("ServerIdentity.css"));
  for (const rule of css) {
    if (
      rule.selector.replaceAll('"', "") ===
        ".otk-server-identity[data-layout=row]"
    ) {
      assertEquals(rule.declarations.get("display"), "flex");
      assertEquals(rule.declarations.get("gap"), "var(--space-3)");
      continue;
    }
    if (
      rule.selector !== ".otk-server-identity" &&
      rule.selector.replaceAll('"', "") !==
        ".otk-server-identity[data-layout=subgrid]"
    ) continue;
    for (const gap of ["gap", "row-gap", "column-gap"]) {
      assertEquals(rule.declarations.has(gap), false, rule.selector);
    }
  }
});

Deno.test("MenuItem owns every menu row face without borrowed consumer classes", async () => {
  const source = await read("surface/MenuItem.tsx");
  assertStringIncludes(
    source,
    'import "./MenuItem.css" with { type: "text" };',
  );
  assertNotMatch(source, /otk-(?:project-chip|command-menu)-/);
  for (
    const face of [
      'const rowClass = "otk-menu-item-row"',
      'class="otk-menu-item-submenu"',
      "`${rowClass} otk-menu-item-submenu-trigger`",
      'class="otk-menu-item-command-row"',
      '"otk-menu-item-command"',
    ]
  ) assertStringIncludes(source, face);
  const css = rules(await read("surface/MenuItem.css"));
  const declaration = (selector: string, key: string) =>
    css.find((rule) => rule.selector === selector)?.declarations.get(key);
  assertEquals(
    declaration(".otk-menu-item-row", "--control-height"),
    "var(--menu-row-height)",
  );
  assertEquals(declaration(".otk-menu-item-row", "padding"), "0");
  assertEquals(
    declaration(".otk-menu-item-row .otk-control-label", "padding-inline-end"),
    "var(--menu-item-inset)",
  );
  assertEquals(
    declaration(".otk-menu-item-submenu-trigger", "height"),
    "var(--menu-row-height)",
  );
  assertEquals(declaration(".otk-menu-item-command", "inline-size"), "100%");
  assertEquals(
    declaration(".otk-menu-item-command.is-destructive", "color"),
    "var(--otk-status-error)",
  );
  assertEquals(
    declaration(".otk-menu-item-command.is-armed", "color"),
    "var(--otk-attention)",
  );
  assertNotMatch(
    await read("ProjectChip.css"),
    /otk-project-chip-menu-row|svg/,
  );
  assertNotMatch(await read("CommandMenu.css"), /otk-command-menu-button/);
});

Deno.test("MenuItem action uses the shared artwork and label slots", async () => {
  const source = new Source(await read("surface/MenuItem.tsx"));
  const action = source.all.find((node) =>
    node.type === "IfStatement" &&
    source.text.slice(node.test.start!, node.test.end!) ===
      'props.kind === "action"'
  );
  assert(action?.type === "IfStatement");
  const content = source.text.slice(
    action.consequent.start!,
    action.consequent.end!,
  );
  assertMatch(
    content,
    /<ControlIcon[^>]*>\s*\{action\.icon\?\.\(\) \?\? action\.statusIndicator\}\s*<\/ControlIcon>/,
  );
  assertStringIncludes(
    content,
    '<span class="otk-control-label">{action.label}</span>',
  );
  assert(
    source.all.some((node) =>
      node.type === "JSXOpeningElement" &&
      source.name(node.name) === "ActionButton" &&
      source.string(source.attr(node, "class")) === "otk-menu-item-action"
    ),
  );
});

Deno.test("picker footers share ListPicker placement and MenuItem faces", async () => {
  const picker = await read("ListPicker.tsx");
  assertMatch(
    picker,
    /<Show when=\{props\.footer\}>\s*<div class="otk-picker-footer">\{props\.footer\}<\/div>\s*<\/Show>/,
  );
  const css = rules(await read("ListPicker.css"));
  assertEquals(
    css.find((rule) => rule.selector === ".otk-picker-footer")
      ?.declarations.get("padding"),
    "var(--space-1) var(--space-2)",
  );
  for (const owner of ["ProgramPicker", "TaskPicker"]) {
    const source = await read(`${owner}.tsx`);
    assertNotMatch(source, /otk-(?:program-)?picker-footer/);
  }
  assertNotMatch(
    await read("TaskPicker.tsx"),
    /import "\.\/ProgramPicker\.css"/,
  );
  assertNotMatch(await read("ProgramPicker.css"), /\b(?:button|svg)\b|footer/);
});
