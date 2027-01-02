// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { iconClass } from "../components/icon-size.ts";

const read = (path: string) =>
  Deno.readTextFile(new URL(`../${path}`, import.meta.url));

Deno.test("W1: settings review paint cannot size sidebar availability facts", async () => {
  for (
    const path of [
      "features/project-settings.tsx",
      "features/project-settings.css",
    ]
  ) {
    const source = await read(path);
    assert(!source.includes("otk-project-availability"));
    assert(source.includes("otk-project-settings-review"));
  }
  assert(
    (await read("components/ProjectInbox.tsx")).includes(
      "otk-project-availability",
    ),
  );
});

Deno.test("W2: icon artwork defaults to chrome and supports compact and inherited sizes", () => {
  assertEquals(iconClass(), "otk-chrome-icon");
  assertEquals(iconClass("compact"), "otk-compact-icon");
  assertEquals(iconClass("inherit"), undefined);
  assertEquals(iconClass("inherit", "custom"), "custom");
  assertEquals(
    iconClass("chrome", "custom otk-chrome-icon custom"),
    "otk-chrome-icon custom",
  );
  assertEquals(
    iconClass("compact", " custom  otk-compact-icon "),
    "otk-compact-icon custom",
  );
});

Deno.test("W2: every exported chrome and tool icon forwards the shared size and class inputs", async () => {
  const icon = await read("components/Icon.tsx");
  assert(
    icon.includes('export type IconSize = "chrome" | "compact" | "inherit"'),
  );
  assert(
    icon.includes(
      "export type IconProps = { class?: string; size?: IconSize }",
    ),
  );
  assert(icon.includes("iconClass(props.size, props.class)"));
  for (
    const path of [
      "components/ChromeIcons.tsx",
      "components/tools/ToolIcons.tsx",
    ]
  ) {
    const source = await read(path);
    const exports = source.split(/(?=export (?:const|function) \w+Icon\b)/)
      .slice(1);
    assert(exports.length >= 3);
    for (const declaration of exports) {
      const body = declaration.replace(/^export /, "").split(
        /export (?:const|function) /,
      )[0];
      assert(body.includes("IconProps"), body.split("\n")[0]);
      assert(body.includes("size={props.size}"), body.split("\n")[0]);
      assert(body.includes("props.class"), body.split("\n")[0]);
    }
  }
  const actions = await read("components/MessageActions.tsx");
  assert(actions.includes("<RunIcon />"));
  assert(!(await read("components/MessageActions.css")).includes("svg"));
  assertMatch(
    await read("components/ChromeIcons.tsx"),
    /<SvgIcon\s+size=\{props\.size\}\s+class=\{props\.class\}/,
  );
});

Deno.test("W2: custom direct callers and tool rows retain their existing artwork sizes", async () => {
  const chip = await read("components/ProjectChip.tsx");
  assertEquals((chip.match(/<Icon size="inherit"/g) ?? []).length, 4);
  assert(
    (await read("components/parts/RecordRow.tsx")).includes(
      '<Icon size="compact">',
    ),
  );
  assert(
    (await read("features/terminal/Terminal.tsx")).includes(
      '<RunIcon size="compact" />',
    ),
  );
  assert(
    !(await read("features/terminal/terminal.css")).includes(
      "otk-terminal-run-icon",
    ),
  );
  assertMatch(
    await read("components/tools/ToolFrame.css"),
    /\.otk-tool-icon svg \{\s*width: var\(--icon-compact\);\s*height: var\(--icon-compact\);/,
  );
  assertMatch(
    await read("theme.css"),
    /\.otk-compact-icon \{\s*width: var\(--icon-compact\);\s*height: var\(--icon-compact\);\s*flex: none;/,
  );
});
