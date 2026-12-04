// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { property } from "./syntax.ts";

const components = "packages/ui/components/";

function exclusiveSegmentCopies(path: string, text: string): number[] {
  if (
    path === `${components}ChoiceFrame.tsx` ||
    path === "packages/ui/features/prompt/approvals.tsx"
  ) return []; // Request choices and the held composer footer.
  const source = new Source(text, path);
  let ownerFound = false;
  return source.all.flatMap((node) => {
    if (node.type === "JSXOpeningElement" && source.attr(node, "selected")) {
      const imported = source.imported(node.name);
      if (
        imported?.name === "default" &&
        imported.module.endsWith("/ImageAction.tsx")
      ) return [node.loc!.start.line];
    }
    if (node.type !== "CallExpression") return [];
    const imported = source.imported(node.callee);
    if (
      imported?.name !== "selection" ||
      !imported.module.endsWith("/selection.ts")
    ) return [];
    const input = source.value(node.arguments[0]);
    if (
      input?.type !== "ObjectExpression" ||
      !input.properties.some((entry) =>
        entry.type === "ObjectProperty" && property(entry.key) === "kind" &&
        source.string(entry.value) === "pressed"
      )
    ) return [];
    const owner = source.function(node);
    const outer = owner && source.parent.get(owner);
    const enclosing = outer && source.function(outer);
    if (
      path === `${components}PreferenceControls.tsx` &&
      !ownerFound &&
      enclosing?.type === "FunctionDeclaration" &&
      enclosing.id?.name === "ExclusiveSegment"
    ) {
      ownerFound = true;
      return [];
    }
    return [node.loc!.start.line];
  });
}

Deno.test("D85: exclusive choice buttons have one segment face", async () => {
  const copies = [];
  for (const [path, text] of await uiSources()) {
    if (path.endsWith(".tsx")) {
      copies.push(
        ...exclusiveSegmentCopies(path, text).map((line) => `${path}:${line}`),
      );
    }
  }
  assertEquals(copies, []);
});

Deno.test("D85: a second pressed selection is rejected, but tabs and binary toggles are not segments", () => {
  assertEquals(
    exclusiveSegmentCopies(
      "Fixture.tsx",
      `import ImageAction, { ImageSegment } from "./ImageAction.tsx";
      <ImageAction selected={fit}>Fit</ImageAction>;
      <ImageAction>Zoom in</ImageAction>;
      <ImageSegment selected={fit}>Fit</ImageSegment>;`,
    ),
    [2],
  );
  assertEquals(
    exclusiveSegmentCopies(
      "Fixture.tsx",
      `import { selection as mark } from "./selection.ts";
      const style = { kind: "pressed", selected: props.value === "agent" };
      <button data-otk-selection="horizontal" {...mark(style)}>Agent</button>;`,
    ),
    [3],
  );
  assertEquals(
    exclusiveSegmentCopies(
      "Fixture.tsx",
      `import { selection, toggle } from "./selection.ts";
      import { ExclusiveSegment as Segment } from "./PreferenceControls.tsx";
      <Segment selected={selected} onChoose={choose}>Agent</Segment>;
      <button role="tab" {...selection({ kind: "selected", selected })} />;
      <button {...toggle({ on })} />;`,
    ),
    [],
  );
});
