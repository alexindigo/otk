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
