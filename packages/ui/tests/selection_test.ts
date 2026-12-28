// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { location, selection } from "../components/selection.ts";

Deno.test("location marks the current place without selection classes", () => {
  assertEquals(location({ current: true, class: "crumb" }), {
    class: "crumb is-current",
    "aria-current": "page",
  });
  assertEquals(location({ current: false, class: "crumb" }), {
    class: "crumb",
    "aria-current": undefined,
  });
});

Deno.test("selection has one shared pointer/underline owner for selected, current and pressed semantics", async () => {
  const css = await Deno.readTextFile(new URL("../theme.css", import.meta.url));
  assert(
    css.includes("--item-inset: calc(12 * var(--otk-unit))") &&
      css.includes("--pill-inset: var(--item-inset)"),
    "Items and action pills share the accepted item inset token",
  );
  assert(
    css.includes("var(--selection-inset, var(--item-inset))") &&
      css.includes(
        "var(--selection-padding, var(--space-1) var(--item-inset))",
      ),
    "Both selection orientations consume the shared item inset",
  );
  for (const selected of [false, true]) {
    for (
      const kind of ["selected", "current", "pressed", "candidate"] as const
    ) {
      const bound = selection({ kind, selected, class: "row" });
      assertEquals(bound.class.split(" ").includes("is-selected"), selected);
      assert(bound.class.includes("row"));
      assertEquals(
        bound["aria-selected"],
        kind === "selected" ? String(selected) : undefined,
      );
      assertEquals(
        bound["aria-current"],
        kind === "current" && selected ? "page" : undefined,
      );
      assertEquals(
        bound["aria-pressed"],
        kind === "pressed" ? String(selected) : undefined,
      );
    }
  }
  const candidate = selection({
    kind: "pressed",
    selected: false,
    candidate: true,
  });
  assert(candidate.class.includes("is-selected"));
  assertEquals(
    candidate["aria-pressed"],
    "false",
    "Moving the candidate never commits an answer",
  );
  const highlighted = selection({
    kind: "selected",
    selected: false,
    highlighted: true,
  });
  assert(highlighted.class.includes("is-highlighted"));
  assert(!highlighted.class.includes("is-selected"));
  assertEquals(highlighted["aria-selected"], "false");
  const applied = selection({
    kind: "candidate",
    selected: false,
    applied: true,
  });
  assert(applied.class.includes("is-applied"));
  assert(!applied.class.includes("is-selected"));
  assertEquals(applied["aria-selected"], undefined);
  assertMatch(
    css,
    /\[data-otk-selection=vertical\]\.otk-selection-item::before\s*\{[^}]*content: "";[^}]*width: calc\(3 \* var\(--otk-unit\)\);[^}]*height: calc\(14 \* var\(--otk-unit\)\);[^}]*margin-inline-start: var\(--selection-pointer-inset\);/,
  );
  assertMatch(
    css,
    /\[data-otk-selection=horizontal\]\.otk-selection-item::after\s*\{[^}]*content: "";[^}]*height: 2px;[^}]*margin-inline: var\(--selection-underline-inset, var\(--space-2\)\);/,
  );
  assertMatch(
    css,
    /\[data-otk-selection\]\.is-selected\s*\{[^}]*background: var\(--selection-fill, var\(--otk-selected\)\);[^}]*box-shadow: var\(--otk-unsettled-outline, var\(--selection-shadow,\s*var\(--otk-selected-shadow\)\)\);/,
  );
  assert(
    !/\[data-otk-reduced-colors\][^{]*\[data-otk-selection/.test(css),
    "Non-colour indicators cannot disappear in reduced colours",
  );
});

Deno.test("navigation paint opts in without inheriting into nested selection controls", async () => {
  const css = await Deno.readTextFile(new URL("../theme.css", import.meta.url));
  for (
    const name of [
      "--selection-fill",
      "--selection-shadow",
      "--selection-underline-color",
    ]
  ) {
    assertMatch(
      css,
      new RegExp(
        `@property ${name} \\{[^}]*syntax: "\\*";[^}]*inherits: false;`,
      ),
    );
  }
  assertMatch(
    css,
    /\.otk-navigation\s*\{[^}]*--selection-fill: transparent;[^}]*--selection-shadow: inset 0 0 0 1.5px var\(--otk-accent\);/,
  );
  assertMatch(
    css,
    /\[data-otk-selection=vertical\]\.otk-selection-item::before\s*\{[^}]*--selection-underline-color: inherit;/,
  );
  assertMatch(
    css,
    /\[data-otk-selection=horizontal\]\.otk-selection-item::after\s*\{[^}]*--selection-underline-color: inherit;/,
  );
  assertMatch(
    css,
    /\.otk-navigation\.is-current\s*\{[^}]*box-shadow: var\(--selection-shadow\);/,
  );
  const tabs = await Deno.readTextFile(
    new URL("../components/Tabs.css", import.meta.url),
  );
  assertMatch(
    tabs,
    /\.otk-tabs-steps :where\(\[role=tab\]\)\s*\{[^}]*--selection-underline-color: var\(--takeover-signal, var\(--otk-fg\)\);/,
  );
});

Deno.test("project row navigation borrows a row-wide Tree frame and omits the artwork track", async () => {
  const component = async (name: string, extension: string) =>
    await Deno.readTextFile(
      new URL(`../components/${name}.${extension}`, import.meta.url),
    );
  const tree = await component("Tree", "css");
  assertMatch(
    tree,
    /\.otk-tree-row\.has-row-surface:not\(\.is-compact\) > \.otk-tree-frame\s*\{[^}]*grid-column-start: junction-start;/,
  );
  assertMatch(
    tree,
    /\.otk-tree-row\.has-row-surface\.is-compact > \.otk-tree-frame\s*\{[^}]*grid-column: compact;/,
  );
  assertMatch(
    tree,
    /\.otk-tree-heading-stem\s*\{[^}]*align-self: stretch;/,
  );
  const row = await component("SidebarRow", "tsx");
  assert(row.includes("<Show when={props.artwork !== false}>"));
  assert(row.includes('props.frame.navigation ? " otk-navigation" : ""'));
  assertMatch(
    await component("SidebarRow", "css"),
    /\.otk-sidebar-row\.has-no-artwork > \.otk-sidebar-row-grid\s*\{[^}]*--sidebar-art-track: 0px;/,
  );
  const inbox = await component("ProjectInbox", "tsx");
  assert(inbox.includes('surface="row"'));
  assert(inbox.includes("navigation: true"));
  assert(inbox.includes("artwork={false}"));
  assert(!inbox.includes("selected={selected()}"));
});

Deno.test("program headings retain production type and compact row roles", async () => {
  const theme = await Deno.readTextFile(
    new URL("../theme.css", import.meta.url),
  );
  assert(theme.includes("--text-label: calc(10 * var(--otk-unit));"));
  const css = await Deno.readTextFile(
    new URL("../components/SectionLabel.css", import.meta.url),
  );
  assertMatch(css, /grid-template-rows: minmax\(var\(--row-compact\), auto\);/);
  assertMatch(css, /font: 400 var\(--text-label\)/);
  assertMatch(css, /letter-spacing: 0?\.08em;/);
  assert(!css.includes("padding-inline-start: var(--selection-mark)"));
});

Deno.test("sidebar tree and disclosure dotted connectors and boxes share the dimmed --tree-line-color token", async () => {
  const theme = await Deno.readTextFile(
    new URL("../theme.css", import.meta.url),
  );
  const tree = await Deno.readTextFile(
    new URL("../components/Tree.css", import.meta.url),
  );
  const disclosure = await Deno.readTextFile(
    new URL("../components/Disclosure.css", import.meta.url),
  );
  const disclosureTsx = await Deno.readTextFile(
    new URL("../components/Disclosure.tsx", import.meta.url),
  );
  assert(
    theme.includes(
      "--tree-line-color: color-mix(in srgb, var(--otk-fg-3) 38%, transparent);",
    ),
    "theme.css must declare the canonical --tree-line-color token",
  );
  assert(
    !tree.includes("--tree-line-color:"),
    "Tree.css must not duplicate the --tree-line-color declaration",
  );
  assertEquals(
    tree.match(/var\(--tree-line-color\)/g)?.length,
    7,
  );
  assert(
    !/repeating-linear-gradient\([^)]*var\(--otk-fg-3\)/.test(tree),
    "Tree.css repeating-linear-gradient connectors must use --tree-line-color",
  );
  assert(
    !/1px dotted var\(--otk-fg-3\)/.test(tree),
    "Tree.css dotted border connectors must use --tree-line-color",
  );
  assert(
    disclosure.includes(
      "border-inline-start: 1px dotted var(--tree-line-color);",
    ),
  );
  assert(
    !/1px dotted var\(--otk-fg-3\)/.test(disclosure),
    "Disclosure.css dotted continuation stem must use --tree-line-color",
  );
  assert(
    disclosureTsx.includes('"is-box": !props.chevron && !props.card'),
    "DisclosureIcon must mark +/- box icons with is-box",
  );
  assertMatch(
    disclosure,
    /\.otk-disclosure-icon:where\(:not\(\.is-card-lead\)\) svg\s*\{[^}]*color: var\(--otk-fg-3\);/,
    "Chevron disclosure icons must keep --otk-fg-3",
  );
  assertMatch(
    disclosure,
    /\.otk-disclosure-icon\.is-box svg\s*\{[^}]*color: var\(--tree-line-color\);/,
    "Box disclosure icons must use --tree-line-color",
  );
  const boxRuleIndex = disclosure.indexOf(".otk-disclosure-icon.is-box svg");
  const framedRuleIndex = disclosure.indexOf(
    ".otk-disclosure-button.is-framed > .otk-disclosure-icon svg",
  );
  assert(
    boxRuleIndex !== -1 && framedRuleIndex !== -1 &&
      boxRuleIndex < framedRuleIndex,
    "Framed disclosure rule must follow .otk-disclosure-icon.is-box svg so framed buttons keep color: inherit",
  );
});

Deno.test("header project leading content is injected and its lamp borrows the row's store", async () => {
  const chip = await Deno.readTextFile(
    new URL("../components/ProjectChip.tsx", import.meta.url),
  );
  assert(chip.includes("leading?: Element"));
  assert(chip.includes("{props.leading}"));
  assert(chip.includes('size="compact"'));
  assert(chip.includes('fallback="none"'));
  assert(!chip.includes("const avatar ="));
  const binding = await Deno.readTextFile(
    new URL("../features/project-chip.tsx", import.meta.url),
  );
  assert(binding.includes("<ProjectLamp"));
  assert(binding.includes("entities={props.entities}"));
  assert(!binding.includes("dependencies?: number"));
  const shell = await Deno.readTextFile(
    new URL("../shell/Shell.tsx", import.meta.url),
  );
  assertMatch(
    shell,
    /entities=\{resources.entities\(\s*owner.sidecarId,?\s*\)\}/,
  );
  assert(!shell.includes("resources.projectRow("));
  const lamp = await Deno.readTextFile(
    new URL("../components/ProjectLamp.tsx", import.meta.url),
  );
  assert(lamp.includes('entityKey("project", props.directory)'));
  assert(lamp.includes("state={lamp(props.entities, key())}"));
  assert(lamp.includes("running={lampRunning(props.entities, key())}"));
  assert(lamp.includes("props.entities && !props.entities.isStale"));
  assert(lamp.includes("props.entities.get(key())?.dependencies"));
  for (const component of ["ProjectTabs", "ProjectInbox"]) {
    const source = await Deno.readTextFile(
      new URL(`../components/${component}.tsx`, import.meta.url),
    );
    assert(source.includes("<ProjectLamp"));
  }
});
