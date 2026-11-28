// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { inspect, viewSources } from "./state-lint.ts";

Deno.test("keyboard focus ports read only native focus and layout", () => {
  const file = "packages/ui/keyboard/focus.ts";
  const source = `
    export function hasLayoutBox(element: HTMLElement): boolean {
      return element.getClientRects().length !== 0;
    }
    export function afterFocusLayout(apply: () => void): void {
      queueMicrotask(apply);
    }
  `;
  const scan = (body: string, path = file) =>
    inspect(new Map([[path, body]])).map((d) => d.rule);
  assertEquals(scan(source), []);
  assertEquals(scan(source, "packages/ui/components/NewView.tsx"), [
    "S5",
    "S6",
  ]);
  assertEquals(scan(source.replace("HTMLElement", "DOMRect")), ["S5"]);
  assertEquals(
    scan(source.replace("queueMicrotask(apply)", "queueMicrotask(retry)")),
    [
      "S6",
    ],
  );
});

Deno.test("a Popover anchor captures geometry only into its typed placement", () => {
  const file = "packages/ui/components/surface/Popover.tsx";
  const source = `
    export function anchorBounds(origin: HTMLElement): DOMRect {
      return origin.getBoundingClientRect();
    }
  `;
  const scan = (body: string, path = file) =>
    inspect(new Map([[path, body]])).map((d) => d.rule);
  assertEquals(scan(source), []);
  assertEquals(scan(source, "packages/ui/components/NewView.tsx"), ["S5"]);
  assertEquals(
    scan(source.replace("return origin", "select(); return origin")),
    ["S5"],
  );
});

Deno.test("browser theme changes have one paired native subscription", () => {
  const file = "packages/ui/theme/engine.ts";
  const source = `
    export function browserThemeEnvironment(doc: Document = document) {
      const media = doc.defaultView!.matchMedia('(prefers-color-scheme: dark)');
      return { watch(change: () => void) {
        media.addEventListener('change', change);
        return () => media.removeEventListener('change', change);
      } };
    }
  `;
  const scan = (body: string, path = file) =>
    inspect(new Map([[path, body]])).map((d) => d.rule);
  assertEquals(scan(source), []);
  assertEquals(scan(source, "packages/ui/NewView.tsx"), ["S6"]);
  assertEquals(
    scan(
      source.replace(
        "removeEventListener('change', change)",
        "removeEventListener('change', other)",
      ),
    ),
    ["S6"],
  );
});

Deno.test("owned browser lifetimes and native DOM effects are not file waivers", async () => {
  const sources = await viewSources();
  const paths = [
    ["clipboard.ts", "getClientRects", "getBoundingClientRect", "S5"],
    [
      "components/ContextMenu.tsx",
      "clearTimeout(opening);\n    };\n  });",
      "clearTimeout(other);\n    };\n  });",
      "S6",
    ],
    [
      "components/MetaRow.tsx",
      "mutation.disconnect()",
      "resize.disconnect()",
      "S6",
    ],
    [
      "components/StatusLight.tsx",
      "onCleanup(() => clearTimeout(timer))",
      "onCleanup(() => clearTimeout(other))",
      "S6",
    ],
    [
      "components/VirtualList.tsx",
      "cancelAnimationFrame(id)",
      "cancelAnimationFrame(other)",
      "S6",
    ],
    [
      "components/VirtualList.tsx",
      "focusObserver.disconnect()",
      "observer?.disconnect()",
      "S6",
    ],
    [
      "components/VirtualList.tsx",
      "getComputedStyle(root).fontSize",
      "getComputedStyle(root).height",
      "S5",
    ],
    [
      "components/hover-intent.ts",
      'removeEventListener("mouseenter", enter)',
      'removeEventListener("mouseenter", blur)',
      "S6",
    ],
    [
      "components/hover-intent.ts",
      "clearTimeout(opening)",
      "clearTimeout(closing)",
      "S6",
    ],
    ["components/hover-intent.ts", "getPropertyValue(token)", "width", "S5"],
    [
      "components/surface/Popover.tsx",
      "afterFocusLayout(() => {",
      "queueMicrotask(() => {",
      "S6",
    ],
    [
      "components/surface/Popover.tsx",
      'popover={props.tooltipOnly ? "manual" : "auto"}',
      'data-popover={props.tooltipOnly ? "manual" : "auto"}',
      "S3",
    ],
  ] as const;
  for (const [file, original, mutant, rule] of paths) {
    const path = `packages/ui/${file}`;
    const source = sources.get(path);
    assert(
      source?.includes(original),
      `${file}: missing production witness ${original}`,
    );
    const scan = (text: string) => inspect(new Map([[path, text]]));
    assertEquals(scan(source!).map((d) => d.rule), [], file);
    const violations = scan(source!.replace(original, mutant));
    assert(
      violations.some((d) => d.rule === rule),
      `${file} accepted ${mutant}`,
    );
  }
});
