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
  Deno.readTextFile(new URL(`../${file}`, import.meta.url));

Deno.test("W3A: CheckboxMarkIcon owns checked paint and preserves its dot contract", async () => {
  const icons = await read("components/ChromeIcons.tsx");
  const checkbox = icons.slice(
    icons.indexOf("export const CheckboxMarkIcon"),
    icons.indexOf("export const TaskStatusIcon"),
  );
  assertMatch(
    checkbox,
    /<rect[\s\S]*?fill=\{props.checked \? "currentColor" : "none"\}/,
  );
  assertMatch(
    checkbox,
    /<Show when=\{props.checked\}>[\s\S]*?<circle[\s\S]*?class="otk-checkbox-dot"[\s\S]*?fill="var\(--otk-cta-label\)"[\s\S]*?stroke="none"/,
  );
  for (
    const [file, slot] of [
      ["Checkbox", "otk-checkbox-mark-slot"],
      ["ChoiceFrame", "otk-choice-mark-slot"],
    ]
  ) {
    const css = await read(`components/${file}.css`);
    assertNotMatch(css, />\s*rect|\.otk-checkbox-dot/);
    assert(
      rules(css).some((rule) =>
        rule.selector.endsWith(`.${slot}`) &&
        rule.declarations.get("color") === "var(--otk-accent)"
      ),
    );
  }
});

Deno.test("W3A: ProjectTabs owns both paging cells around shared EdgeTriangle faces", async () => {
  const tabs = new Source(await read("components/ProjectTabs.tsx"));
  const controls = tabs.all.filter((node) =>
    node.type === "JSXElement" &&
    tabs.name(node.openingElement.name) === "EdgeTriangle"
  );
  assertEquals(controls.length, 2);
  for (const control of controls) {
    const slot = tabs.parent.get(control);
    assert(slot?.type === "JSXElement");
    assertEquals(tabs.name(slot.openingElement.name), "span");
    assertEquals(
      tabs.string(tabs.attr(slot.openingElement, "class")),
      "otk-edge-slot",
    );
  }
  const slot = rules(await read("components/ProjectTabs.css"))
    .find((rule) => rule.selector === ".otk-edge-slot")?.declarations;
  for (
    const [key, value] of [
      ["flex", "none"],
      ["display", "grid"],
      ["place-items", "center"],
      ["inline-size", "var(--control-size)"],
      ["block-size", "var(--control-size)"],
    ]
  ) assertEquals(slot?.get(key), value);
  const edge = await read("components/EdgeTriangle.tsx");
  assertStringIncludes(edge, "<Show when={props.visible}>");
  assertStringIncludes(edge, "<ButtonFace");
  assertStringIncludes(edge, "<Icon>");
  assertStringIncludes(edge, 'class="otk-icon-button otk-edge-triangle"');
  assertNotMatch(edge, /<svg|<button|otk-edge-slot/);
  assertNotMatch(
    await read("components/EdgeTriangle.css"),
    /otk-edge-slot|\.otk-edge-triangle\s+svg/,
  );
  assertNotMatch(
    await Deno.readTextFile(
      new URL("../../../tests/arch/text-layout.ts", import.meta.url),
    ),
    /EdgeTriangle\.css/,
  );
});
