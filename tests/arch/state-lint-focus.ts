// SPDX-License-Identifier: LGPL-3.0-only
import type { ViewSource } from "./state-lint-source.ts";

/** The editor ref and the only port that can register it are composer-private. */
export function composerFocusBypasses(file: ViewSource) {
  if (
    [
      "packages/ui/keyboard/focus.ts",
      "packages/ui/components/Prompt.tsx",
      "packages/ui/components/prompt/PromptText.tsx",
    ].includes(file.path)
  ) return [];
  return file.all.filter((node) => {
    // Do not look up, alias, or register the editor from a view or navigation.
    if (node.type === "Identifier" && node.name === "bindComposerFocus") {
      return true;
    }
    const value = file.string(node);
    if (value && /\botk-prompt-input\b/.test(value)) return true;
    if (value === "bindComposerFocus") return true;
    if (value !== "prompt.focus") return false;
    // Command metadata/key bindings may name the user-facing action. Only
    // syntheses of that action by product code create another focus path.
    const parent = file.parent.get(node);
    return (parent?.type === "CallExpression" ||
      parent?.type === "OptionalCallExpression") &&
      file.ref(parent.callee)?.keys.at(-1) === "run";
  });
}
