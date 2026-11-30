// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { dependencySpecifiers, sourceInventory } from "./analysis.ts";

const root = new URL("../../", import.meta.url);
const components = "packages/ui/components/";

function upwardImports(path: string, source: string): string[] {
  return dependencySpecifiers(source).flatMap((specifier) => {
    if (specifier === undefined) return [`${path}: unresolved dependency`];
    const target = new URL(specifier, new URL(path, root));
    if (!target.href.startsWith(root.href)) return [];
    const to = decodeURIComponent(target.href.slice(root.href.length));
    return /^packages\/ui\/(?:shell(?:\/|\.|$)|state\/shell(?:\/|\.|$))/.test(
        to,
      )
      ? [`${path}: ${specifier}`]
      : [];
  });
}

Deno.test("components cannot import the shell or its state binding", async () => {
  const sources = await sourceInventory({ directories: [components] });
  const errors = [...sources].flatMap(([path, text]) =>
    /\.[cm]?[jt]sx?$/.test(path) ? upwardImports(path, text) : []
  );
  assertEquals(errors, []);
});

Deno.test("component boundary rejects the WorkPanelView shell read, types and indirect import syntax", () => {
  const path = `${components}WorkPanelView.tsx`;
  for (
    const [source, specifier] of [
      [
        `import { useShellPorts as read } from "../shell/context.tsx";`,
        "../shell/context.tsx",
      ],
      [
        `type Work = import("../state/shell.ts").ShellWork;`,
        "../state/shell.ts",
      ],
      [`export * from "./../shell/index.ts";`, "./../shell/index.ts"],
      ["void import(`../shell/Shell.tsx`);", "../shell/Shell.tsx"],
    ]
  ) assertEquals(upwardImports(path, source), [`${path}: ${specifier}`]);
  assertEquals(
    upwardImports(path, `import type { WorkShown } from "@otk/client";`),
    [],
  );
});
