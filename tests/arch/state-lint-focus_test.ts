// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

Deno.test("S23 rejects focus bypasses even in report mode", () => {
  for (
    const source of [
      'document.querySelector("#otk-prompt-input")?.focus()',
      'const editor = document.getElementById("otk-prompt-input"); focusControl(editor)',
      'const register = owner["bindComposerFocus"]; register(home)',
      'commands.run("prompt.focus")',
    ]
  ) {
    const findings = inspect(
      new Map([["packages/ui/components/Other.tsx", source]]),
    );
    assertEquals(findings.map(({ rule }) => rule), ["S23"], source);
    assertEquals(verdict(findings, "report"), 1, source);
  }
});

Deno.test("S23 permits owner writes and semantic focus intents", () => {
  assertEquals(
    inspect(
      new Map([
        [
          "packages/ui/components/Prompt.tsx",
          "owner.bindComposerFocus(home, returned)",
        ],
        ["packages/ui/components/Other.tsx", "focusControl(button)"],
      ]),
    ).filter(({ rule }) => rule === "S23"),
    [],
  );
});
