// SPDX-License-Identifier: LGPL-3.0-only
import { modulePath, type ViewSource } from "./state-lint-source.ts";
import { literal, nodes, property, type t } from "./syntax.ts";

const notice =
  /(?:^|[-_])(?:status|notice|hint|banner|pending|progress|unavailable|feedback)(?:$|[-_])/i;
const modifiers = /^(?:has|is)-(?:status|notice|hint|banner|feedback)$/;
const primitives =
  /^(?:(?:ComposerNotice|Notice)(?:Frame|Row)?|FeedbackStatus|ProgressStatus|OperationFeedback|TitleFeedback|SavedBranchNotice|DraftRecoveryNotice)$/;
const overlay =
  /\/surface\/(?:Popover|Menu|Tooltip|Dialog)\.tsx$|\/Toast\.tsx$/;
const boundary =
  /\/(?:RecordRow|FieldFeedback|PaneState|PaneHero|MetaRow|ChromeMeta|ActionSlot)\.tsx$/;

/** Report ownership edges, not strings that happen to sound like notices. */
export function inFlowNotices(
  s: ViewSource,
  styles: ReadonlyMap<string, string>,
  emit: (node: t.Node, edge: string) => void,
) {
  const css = [...s.all].flatMap((n) => {
    if (n.type !== "ImportDeclaration" || !n.source.value.endsWith(".css")) {
      return [];
    }
    const source = styles.get(modulePath(s.path, n.source.value));
    return source ? [source.replace(/\/\*[\s\S]*?\*\//g, "")] : [];
  }).join("\n");
  const component = (n: t.JSXOpeningElement) => {
    const origin = s.importOrigin(n.name);
    return {
      name: origin?.name === "default"
        ? origin.module.split("/").at(-1)?.replace(/\.tsx?$/, "") ?? ""
        : origin?.name ?? property(n.name) ?? "",
      module: origin?.module ?? "",
    };
  };
  const value = (n: t.JSXOpeningElement, key: string) => {
    const attr = s.attr(n, key);
    return attr?.type === "JSXExpressionContainer" ? attr.expression : attr;
  };
  const classNodes = (n: t.JSXOpeningElement) => {
    const expression = value(n, "class");
    return expression ? [...nodes(expression)] : [];
  };
  const classes = (n: t.JSXOpeningElement) =>
    classNodes(n)
      .filter((part) =>
        part.type === "StringLiteral" || part.type === "TemplateElement"
      )
      .flatMap((part) =>
        (part.type === "StringLiteral" ? part.value : part.value.raw).split(
          /\s+/,
        )
      );
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  const declarations = (name: string) =>
    rules.filter(([, selector]) =>
      selector.split(",").some((item) => item.trim() === `.${name}`)
    ).map(([, , declarations]) => declarations).join(";");
  const visuallyClipped = (n: t.JSXOpeningElement) =>
    classes(n).some((name) =>
      /position\s*:\s*(?:absolute|fixed)\b/.test(declarations(name))
    );
  const protectedSlot = (n: t.JSXOpeningElement) => {
    const { module } = component(n);
    if (overlay.test(module) || visuallyClipped(n)) return true;
    if (boundary.test(module)) return !value(n, "hidden");
    return classes(n).some((name) => {
      const rule = declarations(name);
      return /(?:^|;)\s*(?:block-size|height)\s*:\s*(?!auto\b)\S+/.test(rule) &&
        !/display\s*:\s*none/.test(rule) && !value(n, "hidden");
    });
  };
  for (const n of s.all) {
    if (n.type !== "JSXOpeningElement" || !s.live(n)) continue;
    for (const part of classNodes(n)) {
      if (part.type !== "ObjectProperty") continue;
      const key = property(part.key);
      if (
        key && modifiers.test(key) && literal(part.value) === undefined &&
        rules.some(([, selector, body]) =>
          selector.includes(`.${key}`) &&
          /(?:grid|flex|width|height|display|margin|padding)/.test(body)
        )
      ) {
        emit(part, `conditional layout class ${key}`);
      }
    }
    const { name, module } = component(n);
    const role = literal(value(n, "role"));
    const named = ["status", "alert", "note"].includes(String(role)) ||
      primitives.test(name) || classes(n).some((name) => notice.test(name));
    if (!named || overlay.test(module) || visuallyClipped(n)) continue;
    const element = s.parent.get(n);
    if (!element || element.type !== "JSXElement") continue;
    const hidden = value(n, "hidden");
    if (hidden && literal(hidden) === undefined) {
      emit(n, "reactive hidden attribute");
      continue;
    }
    const style = value(n, "style");
    if (
      style &&
      [...nodes(style)].some((part) =>
        part.type === "ObjectProperty" && property(part.key) === "display" &&
        [...nodes(part.value)].some((value) => literal(value) === "none")
      )
    ) {
      emit(n, "reactive display removal");
      continue;
    }
    let edge: t.Node | undefined;
    for (let p = s.parent.get(element); p; p = s.parent.get(p)) {
      if (p.type === "JSXElement") {
        if (protectedSlot(p.openingElement)) {
          edge = undefined;
          break;
        }
        const origin = component(p.openingElement);
        if (/^(?:Show|Match)$/.test(origin.name)) edge ??= p.openingElement;
      } else if (
        p.type === "ConditionalExpression" || p.type === "LogicalExpression"
      ) {
        edge ??= p;
      } else if (
        (p.type === "FunctionDeclaration" ||
          p.type === "ArrowFunctionExpression") && !edge
      ) {
        // A render prop under Show can still reach its conditional owner.
        const ancestor = s.parent.get(p);
        if (
          !ancestor || ancestor.type === "VariableDeclarator" ||
          p.type === "FunctionDeclaration"
        ) break;
      }
    }
    if (edge) emit(n, "conditional mount or branch");
    else if (
      !protectedSlot(n) &&
      element.children.some((child) =>
        child.type === "JSXExpressionContainer" &&
        child.expression.type !== "JSXEmptyExpression" &&
        (child.expression.type === "LogicalExpression" ||
          child.expression.type === "ConditionalExpression") &&
        ![...nodes(child.expression)].some((part) =>
          part.type === "JSXElement" || part.type === "JSXFragment"
        )
      )
    ) {
      emit(n, "reactive notice content");
    }
  }
}
