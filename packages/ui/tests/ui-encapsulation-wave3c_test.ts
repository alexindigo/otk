// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { Source } from "../../../tests/arch/analysis.ts";
import { rules } from "../../../tests/arch/styles.ts";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("W3C: DisplayMenu borrows the shared icon button without a copied stylesheet", async () => {
  await assertRejects(
    () => Deno.stat(new URL("../components/DisplayMenu.css", import.meta.url)),
    Deno.errors.NotFound,
  );
  const source = new Source(await read("DisplayMenu.tsx"));
  const popover = source.all.find((node) =>
    node.type === "JSXOpeningElement" && source.name(node.name) === "Popover"
  );
  assert(popover?.type === "JSXOpeningElement");
  assertEquals(
    source.string(source.attr(popover, "triggerClass")),
    "otk-icon-button otk-display-trigger",
  );
  assertNotMatch(source.text, /DisplayMenu\.css/);
});

Deno.test("W3C: OwnerIndicator selects each icon's public compact or chrome size", async () => {
  const source = await read("OwnerIndicator.tsx");
  for (const icon of ["ServerIcon", "ContainerIcon"]) {
    assertMatch(
      source,
      new RegExp(
        `<${icon}\\s+size=\\{props\\.small \\? "compact" : "chrome"\\}`,
      ),
    );
  }
  assertNotMatch(await read("OwnerIndicator.css"), />\s*svg\b/);
});

Deno.test("W3C: Subagents supplies compact artwork without sizing descendant SVGs", async () => {
  assertStringIncludes(
    await read("Subagents.tsx"),
    '<CheckAllIcon size="compact" />',
  );
  assertNotMatch(await read("Subagents.css"), />\s*svg\b/);
});

Deno.test("W3C: Sidebar's new session keeps its action on the shared icon button face", async () => {
  const text = await read("Sidebar.tsx");
  const source = new Source(text);
  const button = source.all.find((node) =>
    node.type === "JSXElement" &&
    source.string(source.attr(node.openingElement, "class")) ===
      "otk-icon-button otk-legacy-new-session"
  );
  assert(button?.type === "JSXElement");
  assertEquals(source.name(button.openingElement.name), "ButtonFace");
  assert(
    button.children.some((node) =>
      node.type === "JSXElement" &&
      source.name(node.openingElement.name) === "PlusIcon"
    ),
  );
  assert(
    button.children.every((node) =>
      node.type !== "JSXText" || !node.value.trim()
    ),
  );
  assertStringIncludes(
    text,
    "aria-label={`New session in ${group().directory}`}",
  );
  assertStringIncludes(text, 'disabled={sidecar().status !== "connected"}');
  assertStringIncludes(
    text,
    'help="New session - start a conversation in this directory."',
  );
  assertMatch(
    text,
    /onClick=\{\(\) =>\s*void create\(\{\s*id: sidecar\(\)\.id,\s*directory: group\(\)\.directory,\s*\}\)\}/,
  );
  const styles = rules(await read("Sidebar.css"));
  const session = styles.find((rule) =>
    rule.selector.endsWith(".otk-legacy-new-session")
  )?.declarations;
  assertEquals(session?.get("flex"), "0 0 auto");
  assertEquals(session?.has("padding"), false);
});

Deno.test("W3C: Toasts supplies its own compact project and task labels through MetaItem", async () => {
  const text = await read("Toasts.tsx");
  const source = new Source(text);
  for (const name of ["otk-toast-project-item", "otk-toast-task"]) {
    const item = source.all.find((node) =>
      node.type === "JSXOpeningElement" &&
      source.name(node.name) === "MetaItem" &&
      source.string(source.attr(node, "class")) === name
    );
    assert(item?.type === "JSXOpeningElement");
    assert(source.attr(item, "compact"));
    assert(source.attr(item, "title"));
    assertEquals(source.attr(item, "compactInPlace"), undefined);
  }
  assertStringIncludes(text, "compact={projectLabel(true)}");
  assertMatch(
    text,
    /compact=\{sessionLabel\(\)\s*\? taskLabel\(task, true\)\s*: undefined\}/,
  );
  assertStringIncludes(text, "{projectLabel()}");
  assertStringIncludes(text, "? taskLabel(task)");
  for (const name of ["project", "task"]) {
    assertMatch(
      text,
      new RegExp(
        `"otk-toast-${name}-name otk-control-label",\\s*\\{ "is-compact": compact \\}`,
      ),
    );
  }
  const styles = rules(await read("Toasts.css"));
  for (const name of ["project", "task"]) {
    const label = styles.find((rule) =>
      rule.selector === `.otk-toast-${name}-name.is-compact`
    )?.declarations;
    assertEquals(label?.get("max-inline-size"), "8ch");
  }
  const meta = await read("MetaRow.tsx");
  assertStringIncludes(
    meta,
    '<span class="otk-meta-compact" aria-hidden="true">{props.compact}</span>',
  );
});

Deno.test("W3C: Toasts leaves MetaItem state and the shared Toast dismiss geometry to their owners", async () => {
  const styles = await read("Toasts.css");
  assertNotMatch(styles, /\.otk-toast-close\b|\.otk-meta-item\b/);
  assertStringIncludes(
    await read("surface/Toast.tsx"),
    'class="otk-icon-button otk-toast-close"',
  );
  assertEquals(
    rules(await Deno.readTextFile(new URL("../theme.css", import.meta.url)))
      .find((rule) => rule.selector === ".otk-icon-button")
      ?.declarations.get("width"),
    "var(--control-size)",
  );
});
