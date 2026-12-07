// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, ViewSource } from "./state-lint-source.ts";
import type { t } from "./syntax.ts";

function contributesText(
  source: ViewSource,
  node: t.Node,
  expression: t.Node,
): boolean {
  for (
    let parent = source.parent.get(node);
    parent && node !== expression;
    parent = source.parent.get(node)
  ) {
    if (
      parent.type === "JSXElement" || parent.type === "JSXFragment" ||
      parent.type === "JSXAttribute" ||
      parent.type === "ConditionalExpression" && parent.test === node ||
      parent.type === "LogicalExpression" && parent.operator === "&&" &&
        parent.left === node
    ) return false;
    node = parent;
  }
  return true;
}

/** Routing keys may be used in commands, DOM identities and details tooltips,
 * never as the visible or accessible label. Inspect aliases and selectors too. */
export function rawInstanceLabel(
  source: ViewSource,
  expression: t.Node,
  sink: string,
): t.Node | undefined {
  if (
    !/^(?:children|label|aria-label|name|word|text|description|detail|meta|heading|message|body|trigger)$/i
      .test(sink)
  ) {
    return;
  }
  const projected = new Set<t.Node>();
  for (const node of source.flow(expression)) {
    if (projected.has(node) || !contributesText(source, node, expression)) {
      continue;
    }
    if (call(node)) {
      const origin = source.importOrigin(node.callee);
      if (
        origin?.module === "@otk/protocol" && origin.name === "instanceLabel"
      ) {
        for (const arg of node.arguments) {
          for (const part of source.flow(arg)) projected.add(part);
        }
      }
    }
    if (!member(node) && node.type !== "Identifier") continue;
    const parent = source.parent.get(node);
    if (
      node.type === "Identifier" && member(parent) && parent.property === node
    ) continue;
    const ref = source.ref(node);
    const field = ref?.keys.at(-1);
    const owner = ref?.keys.at(-2) ??
      (ref?.node.type === "Identifier" ? ref.node.name : undefined);
    if (
      /^(?:instance|instanceID|instanceKey)$/i.test(
        field ?? (node.type === "Identifier" ? node.name : ""),
      ) ||
      /^(?:id|label)$/i.test(field ?? "") &&
        /^(?:instance|harnessInstance)$/i.test(owner ?? "") ||
      field === "owner" && /^(?:entry|session|metadata)$/i.test(owner ?? "")
    ) return node;
  }
}
