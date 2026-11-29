// SPDX-License-Identifier: LGPL-3.0-only
import { jsxKey, member, type ViewSource } from "./state-lint-source.ts";
import { literal, property, type t } from "./syntax.ts";

const hint = /placeholder/i;

/** Model-drawn editors accept document runs/atoms, not authored hint copy. */
export function editorPlaceholders(
  s: ViewSource,
  emit: (node: t.Node, reason: string) => void,
) {
  const fields = (n: t.JSXOpeningElement) => {
    const result = new Map<string, t.Node>();
    const spread = (value: t.Node, depth = 0) => {
      const ref = s.ref(value);
      if (
        depth > 8 || ref?.keys.length || ref?.node.type !== "ObjectExpression"
      ) return;
      for (const p of ref.node.properties) {
        if (p.type === "SpreadElement") spread(p.argument, depth + 1);
        else if (p.type === "ObjectProperty") {
          const name = p.computed ? s.staticKey(p.key) : property(p.key);
          if (name) result.set(name.toLowerCase(), p.value);
        }
      }
    };
    for (const attr of n.attributes) {
      if (attr.type === "JSXSpreadAttribute") spread(attr.argument);
      else result.set(jsxKey(attr).toLowerCase(), attr.value ?? attr);
    }
    return result;
  };
  const componentHint = (n: t.JSXOpeningElement) => {
    const origin = s.importOrigin(n.name);
    return hint.test(property(n.name) ?? "") || !!origin &&
        hint.test(
          origin.name === "default"
            ? origin.module.split("/").at(-1)!
            : origin.name,
        );
  };
  const hintClass = (value: t.Node) =>
    [...s.flow(value)].some((part) =>
      hint.test(
        literal(part) ??
          (part.type === "ObjectProperty" ? property(part.key) ?? "" : ""),
      )
    );
  const seen = new Set<t.Node>();
  function walk(n: t.Node, descendant = true) {
    if (seen.has(n) || !s.live(n)) return;
    seen.add(n);
    if (n.type === "JSXElement") {
      const open = n.openingElement;
      const attrs = fields(open);
      if (
        (descendant && componentHint(open)) ||
        [...attrs].some(([key, value]) =>
          key === "placeholder" || key.startsWith("data-") && hint.test(key) ||
          ["class", "classname", "classlist", "id"].includes(key) &&
            hintClass(value)
        )
      ) {
        emit(open, "placeholder markup or paint attribute");
        return;
      }
      for (const key of ["children", "innerhtml", "textcontent", "innertext"]) {
        const content = attrs.get(key);
        if (content) walk(content);
      }
      for (const child of n.children) walk(child);
    } else if (n.type === "JSXFragment") {
      for (const child of n.children) walk(child);
    } else if (n.type === "JSXExpressionContainer") walk(n.expression);
    else if (n.type === "JSXText" || n.type === "StringLiteral") {
      if (n.value.trim()) emit(n, "authored text in the editor");
    } else if (n.type === "ConditionalExpression") {
      walk(n.consequent);
      walk(n.alternate);
    } else if (n.type === "LogicalExpression") {
      if (n.operator !== "&&") walk(n.left);
      walk(n.right);
    } else if (
      n.type === "ArrowFunctionExpression" || n.type === "FunctionExpression"
    ) {
      for (const result of s.output(n)) walk(result);
    } else {
      const ref = s.ref(n);
      if (ref?.node !== n && ref?.keys.length === 0) walk(ref.node);
      else if (
        [...s.flow(n)].some((part) =>
          hint.test(
            member(part)
              ? s.key(part) ?? ""
              : part.type === "Identifier"
              ? part.name
              : "",
          )
        )
      ) emit(n, "placeholder bound as document content");
    }
  }
  for (const n of s.all) {
    if (n.type !== "JSXElement") continue;
    const value = fields(n.openingElement).get("contenteditable");
    if (!value) continue;
    const setting = s.ref(value)?.node;
    if (
      literal(setting)?.toLowerCase() === "false" ||
      setting?.type === "BooleanLiteral" && !setting.value
    ) continue;
    walk(n, false);
  }
}
