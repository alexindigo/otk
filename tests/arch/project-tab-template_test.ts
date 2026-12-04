// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source } from "./analysis.ts";

function tabTemplateErrors(text: string): string[] {
  const source = new Source(text);
  const tabs = source.all.filter((node) =>
    node.type === "JSXOpeningElement" &&
    node.attributes.some((attr) =>
      attr.type === "JSXAttribute" && source.name(attr.name) === "role" &&
      attr.value?.type === "StringLiteral" && attr.value.value === "tab"
    )
  );
  const callSites = source.all.filter((node) =>
    node.type === "JSXOpeningElement" && source.name(node.name) === "Tab"
  );
  return [
    ...(tabs.length === 1 ? [] : ["expected one tab face"]),
    ...(callSites.length === 1 ? [] : ["expected one mapped Tab call"]),
  ];
}

Deno.test("D121: the project strip renders both kinds through one Tab face", async () => {
  const shared = 'function Tab() { return <button role="tab" />; }';
  const strip = "<For each={tabs()}>{(tab) => <Tab item={tab} />}</For>;";
  assertEquals(tabTemplateErrors(`${shared}\n${strip}`), []);
  assertEquals(
    tabTemplateErrors(`${shared}\n${strip}\n<button role="tab" />`),
    ["expected one tab face"],
  );
  assertEquals(
    tabTemplateErrors(`${shared}\n${strip}\n<Tab item={discovered()} />`),
    ["expected one mapped Tab call"],
  );
  assertEquals(
    tabTemplateErrors(
      await Deno.readTextFile(
        "packages/ui/components/ProjectTabs.tsx",
      ),
    ),
    [],
  );
});
