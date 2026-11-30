// SPDX-License-Identifier: LGPL-3.0-only
import { call, jsxKey, member, type ViewSource } from "./state-lint-source.ts";
import { literal, property, type t } from "./syntax.ts";

const copySink =
  /^(?:aria-description|description|hint|optionTooltip|status|tooltip)$/;
const actionName = /^(?:actionLabel|commandLabel|label|triggerLabel)$/;
const surgery =
  /^(?:to(?:Locale)?(?:Lower|Upper)Case|replace(?:All)?|split|slice|substring|substr|trim(?:Start|End)?)$/;

/** Status has its own subject; changing case does not turn an action into one. */
export function statusCopy(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
) {
  const changedLabel = (receiver: t.Node) =>
    [...s.flow(receiver)].some((n) => {
      if (s.ref(n)?.keys.some((key) => actionName.test(key))) return true;
      if (n.type !== "Identifier") return false;
      if (actionName.test(n.name)) return true;
      const binding = s.origin(n);
      const field = binding && s.parent.get(binding.declaration);
      return field?.type === "ObjectProperty" &&
        s.parent.get(field)?.type === "ObjectPattern" &&
        actionName.test(property(field.key) ?? "");
    });
  const seen = new Set<t.Node>();
  const check = (input: t.Node | null | undefined) => {
    for (const n of s.flow(input)) {
      if (!call(n) || !member(n.callee)) continue;
      const method = n.callee.computed
        ? s.staticKey(n.callee.property)
        : property(n.callee.property);
      if (method && surgery.test(method) && changedLabel(n.callee.object)) {
        const ref = s.ref(n.callee.object);
        // The first operation on the label is enough to identify the rewrite.
        if (ref && call(ref.node) && member(ref.node.callee)) continue;
        if (seen.has(n)) continue;
        seen.add(n);
        emit(n, `${method} on an action label`);
      }
    }
  };
  for (const n of s.all) {
    if (!s.live(n)) continue;
    if (n.type === "JSXAttribute" && copySink.test(jsxKey(n))) {
      check(n.value);
    } else if (n.type === "JSXElement") {
      const start = n.openingElement;
      if (
        literal(s.attr(start, "role")) === "status" ||
        (s.importOrigin(start.name)?.name ?? property(start.name)) ===
          "PickerStatus"
      ) {
        for (const child of n.children) check(child);
      }
    } else if (call(n) && s.importOrigin(n.callee)?.name === "tooltip") {
      check(n.arguments[0]);
    }
  }
}
