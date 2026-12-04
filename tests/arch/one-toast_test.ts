// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { nodes, property } from "./syntax.ts";

function toastMarkup(text: string, path: string): string[] {
  const source = new Source(text, path);
  const marks = new Set(["otk-toast", "otk-toast-gap", "otk-toast-close"]);
  return source.all.flatMap((node) => {
    if (
      node.type !== "JSXAttribute" || property(node.name) !== "class"
    ) return [];
    return [
      ...new Set(
        [...nodes(node)].flatMap((part) =>
          source.string(part)?.split(/\s+/).filter((name) => marks.has(name)) ??
            []
        ),
      ),
    ];
  });
}

Deno.test("D85: the in-page toast frame and close button have one owner", async () => {
  const markup = [...await uiSources()].flatMap(([path, text]) =>
    path.endsWith(".tsx")
      ? toastMarkup(text, path).map((mark) => [path, mark])
      : []
  );
  const owner = "packages/ui/components/surface/Toast.tsx";
  assertEquals(markup.sort(), [
    [owner, "otk-toast"],
    [owner, "otk-toast-close"],
    [owner, "otk-toast-gap"],
  ]);
});

Deno.test("D85: reject a copied system card and dismiss button, not injected content", () => {
  assertEquals(
    toastMarkup(
      '<article class="otk-toast"><button class="otk-icon-button otk-toast-close" /></article>',
      "Fixture.tsx",
    ),
    ["otk-toast", "otk-toast-close"],
  );
  assertEquals(
    toastMarkup("<Toast content={serverNotice} />", "Fixture.tsx"),
    [],
  );
});

function hasServerReloadCopy(text: string, path: string): boolean {
  const source = new Source(text, path);
  return source.all.some((node) =>
    node.type === "ImportSpecifier" && property(node.imported) === "ReloadIcon"
  );
}

Deno.test("D85: server status faces inject intent into the shared Reload control", async () => {
  const sources = await uiSources();
  for (const name of ["ConnectionBadge", "ServerCheck"]) {
    const path = `packages/ui/components/${name}.tsx`;
    const text = sources.get(path)!;
    assertEquals(hasServerReloadCopy(text, path), false);
    assertEquals(
      new Source(text, path).all.some((node) =>
        node.type === "JSXOpeningElement" &&
        "name" in node.name && node.name.name === "ServerReloadAction"
      ),
      true,
    );
  }
  assertEquals(
    hasServerReloadCopy(
      'import { ReloadIcon as Refresh } from "./ChromeIcons.tsx"; <button><Refresh /></button>;',
      "Fixture.tsx",
    ),
    true,
  );
});
