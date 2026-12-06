// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { rules } from "./styles.ts";

const appearance = "packages/ui/components/button-appearance.ts";
const modifiers =
  /(?:^|[\s.'"`(,])otk-(?:primary|cta-label|confirm-danger)(?![\w-])/;
const localPaint =
  /\.(?:otk-terminal-run|otk-(?:send|stop)-button|otk-server-check-action)(?![\w-])/;

// D132: keep the exact existing contextual paints, not new local overrides.
const retainedPaint: Record<string, Record<string, string>> = {
  "packages/ui/components/ServerCheck.css:.otk-server-check-action.otk-primary":
    { background: "color-mix(in oklab, var(--otk-action) 72%, var(--otk-bg))" },
  "packages/ui/components/ServerCheck.css:.otk-server-check-action[aria-disabled=true]:where(:not(.otk-primary))":
    { color: "var(--otk-fg-3)" },
  "packages/ui/features/terminal/terminal.css:.otk-terminal-run": {
    background: "var(--otk-accent)",
  },
  "packages/ui/features/terminal/terminal.css:.otk-terminal-run:hover:not(:disabled)":
    { background: "color-mix(in srgb, var(--otk-accent) 88%, var(--otk-fg))" },
  "packages/ui/components/prompt/footer/SubmitControl.css:.otk-send-button[aria-busy=true]>svg":
    { opacity: ".65" },
  "packages/ui/components/prompt/footer/SubmitControl.css:.otk-stop-button[aria-busy=true]>svg":
    { opacity: ".65" },
  "packages/ui/features/dialogs.css:.otk-confirm-danger": {
    background: "var(--otk-danger)",
    color: "var(--otk-accent-on)",
  },
  "packages/ui/features/dialogs.css:.otk-confirm-danger:hover": {
    background: "color-mix(in srgb, var(--otk-danger) 85%, var(--otk-fg))",
    color: "var(--otk-accent-on)",
  },
};

function primaryBypasses(path: string, text: string): string[] {
  if (path.endsWith(".css")) {
    if (path === "packages/ui/theme.css") return [];
    return rules(text).filter(({ selector, declarations, condition }) => {
      const known = condition
        ? undefined
        : retainedPaint[`${path}:${selector}`];
      if (!known && modifiers.test(selector)) return true;
      if (!known && !localPaint.test(selector)) return false;
      return [...declarations].some(([key, value]) =>
        /^(background|color|font-weight|-webkit-text-stroke|paint-order|opacity|outline)/
          .test(key) &&
        value.replace(/\s/g, "") !== known?.[key]?.replace(/\s/g, "")
      );
    }).map(({ selector }) => selector);
  }
  if (path === appearance || !modifiers.test(text)) return [];
  const source = new Source(text, path);
  return source.all.flatMap((node) =>
    (node.type === "StringLiteral" || node.type === "TemplateElement") &&
      modifiers.test(
        node.type === "StringLiteral" ? node.value : node.value.raw,
      )
      ? [`${node.loc!.start.line}: primary class must come from ButtonFace`]
      : []
  );
}

Deno.test("primary paint rejects a raw CTA, aliased class, and component paint override", () => {
  assertEquals(
    primaryBypasses(
      "Fixture.tsx",
      '<button class="otk-primary">Reload</button>',
    ).length,
    1,
  );
  assertEquals(
    primaryBypasses(
      "Fixture.tsx",
      "const fill = `otk-primary ${shape}`; <ActionButton class={fill} />;",
    ).length,
    1,
  );
  assertEquals(
    primaryBypasses(
      "Fixture.css",
      ".toast .otk-primary:hover { color: black; }",
    ).length,
    1,
  );
  assertEquals(
    primaryBypasses(
      "Fixture.css",
      ".otk-terminal-run:hover { background: orange; }",
    ).length,
    1,
  );
  assertEquals(
    primaryBypasses("Fixture.tsx", '<ActionButton appearance="primary" />'),
    [],
  );
  assertEquals(
    primaryBypasses("Fixture.css", ".otk-terminal-run { padding: 8px; }"),
    [],
  );
  const terminal = "packages/ui/features/terminal/terminal.css";
  assertEquals(
    primaryBypasses(
      terminal,
      ".otk-terminal-run { background: var(--otk-accent); }",
    ),
    [],
  );
  assertEquals(
    primaryBypasses(terminal, ".otk-terminal-run { background: red; }"),
    [".otk-terminal-run"],
  );
});

Deno.test("only the shared button face and tokens own CTA paint", async () => {
  const violations = [...await productionSources()].flatMap(([path, text]) =>
    path.startsWith("packages/ui/")
      ? primaryBypasses(path, text).map((entry) => `${path}:${entry}`)
      : []
  );
  assertEquals(violations, []);
});
