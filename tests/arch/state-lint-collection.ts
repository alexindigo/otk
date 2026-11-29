// SPDX-License-Identifier: LGPL-3.0-only
import { call, jsxKey, member, type ViewSource } from "./state-lint-source.ts";
import { property, type t } from "./syntax.ts";

const collections =
  /^(?:rows|items|entries|members|sessions|keys|roster|ids|each)$/;
const counters =
  /^(?:count|badge|totalCount|rowCount|itemCount|entryCount|memberCount|sessionCount)$/;

/** A paired summary must borrow its own collection, including the selection
 * boundary. Two calls to the same selector with different arguments differ. */
export function collectionSummaries(
  source: ViewSource,
  report: (node: t.Node, operation: string) => void,
): void {
  const normalized = (node: t.Node): t.Node => {
    const ref = source.ref(node);
    return ref && !ref.keys.length ? ref.node : node;
  };
  const signature = (node: t.Node, depth = 0): string => {
    const ref = source.ref(node);
    if (depth > 12 || !ref) return `?${node.start}`;
    const { node: base, keys } = ref;
    const path = keys.length ? "." + keys.join(".") : "";
    if (base.type === "Identifier") {
      const binding = source.binding(base.name, base);
      return `${base.name}@${binding?.declaration.start ?? "global"}${path}`;
    }
    if (call(base)) {
      const fn = source.localFunction(base.callee);
      const outputs = fn && source.output(fn);
      if (!base.arguments.length && outputs?.length === 1) {
        return signature(outputs[0], depth + 1) + path;
      }
      return signature(base.callee, depth + 1) + "(" +
        base.arguments.map((arg) => signature(arg, depth + 1)).join(",") +
        ")" + path;
    }
    if (base.type === "StringLiteral" || base.type === "NumericLiteral") {
      return JSON.stringify(base.value) + path;
    }
    return `${base.type}@${base.start}${path}`;
  };
  const owner = (n: t.Node) => {
    const ref = source.ref(n);
    return ref?.keys.length
      ? signature(n).slice(0, -ref.keys.at(-1)!.length - 1)
      : undefined;
  };
  const paired = (summary: t.Node, rows: t.Node, depth = 0): boolean => {
    if (depth > 12) return false;
    const value = normalized(summary), items = normalized(rows);
    const ref = source.ref(value);
    if (member(value) || ref && ref.keys.length) {
      const field = ref?.keys.at(-1);
      if (field === "length" || field === "size") {
        return owner(value) === signature(items);
      }
      // A published row collection and its total may be siblings in the
      // same snapshot (for example a bounded page with a full total).
      return !!field && counters.test(field) &&
        owner(value) !== undefined && owner(value) === owner(items);
    }
    if (call(value)) {
      const fn = source.localFunction(value.callee);
      const results = fn && source.output(fn);
      return !!results?.length &&
        results.every((result) => paired(result, rows, depth + 1));
    }
    if (value.type === "ConditionalExpression") {
      return paired(value.consequent, rows, depth + 1) &&
        paired(value.alternate, rows, depth + 1);
    }
    if (value.type === "LogicalExpression" && value.operator === "??") {
      return paired(value.left, rows, depth + 1) &&
        (value.right.type === "NumericLiteral" && value.right.value === 0 ||
          paired(value.right, rows, depth + 1));
    }
    return value.type === "NumericLiteral" && value.value === 0 &&
      items.type === "ArrayExpression" && !items.elements.length;
  };
  const inspect = (fields: Map<string, t.Node>) => {
    const rows = [...fields].filter(([name]) => collections.test(name));
    for (const [name, value] of fields) {
      if (!counters.test(name) || !rows.length) continue;
      const prefix = name.slice(0, -"Count".length).toLowerCase();
      const peers = rows.filter(([key]) => key.startsWith(prefix));
      const candidates = peers.length ? peers : rows;
      if (!candidates.some(([, items]) => paired(value, items))) {
        report(value, name);
      }
    }
  };
  const attributes = (element: t.JSXOpeningElement) =>
    new Map(
      element.attributes.flatMap((p) =>
        p.type === "JSXAttribute" && p.value?.type === "JSXExpressionContainer"
          ? [[jsxKey(p), p.value.expression] as const]
          : []
      ),
    );
  const siblings = (children: t.JSXElement["children"]) => {
    const elements = children.filter((child): child is t.JSXElement =>
      child.type === "JSXElement"
    );
    const lists = elements.flatMap(({ openingElement: element }) =>
      [...attributes(element)].flatMap(([name, value]) =>
        collections.test(name) ? [value] : []
      )
    );
    if (lists.length !== 1) return;
    for (const el of elements) {
      const fields = attributes(el.openingElement);
      if ([...fields.keys()].some((key) => collections.test(key))) continue;
      const name = source.importOrigin(el.openingElement.name)?.name ??
        property(el.openingElement.name);
      if (!name || !/(?:Badge|Count|Summary)$/.test(name)) continue;
      for (const [key, value] of fields) {
        if (counters.test(key) && !paired(value, lists[0])) report(value, key);
      }
      for (const child of el.children) {
        if (
          child.type === "JSXExpressionContainer" &&
          child.expression.type !== "JSXEmptyExpression" &&
          !paired(child.expression, lists[0])
        ) report(child.expression, name);
      }
    }
  };
  for (const node of source.all) {
    if (node.type === "ObjectExpression") {
      inspect(
        new Map(
          node.properties.flatMap((p) =>
            p.type === "ObjectProperty" && source.patternProperty(p)
              ? [[source.patternProperty(p)!, p.value]]
              : []
          ),
        ),
      );
    } else if (node.type === "JSXOpeningElement") {
      inspect(attributes(node));
    } else if (node.type === "JSXElement" || node.type === "JSXFragment") {
      siblings(node.children);
    }
  }
}
