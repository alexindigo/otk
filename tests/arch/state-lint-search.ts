// SPDX-License-Identifier: LGPL-3.0-only
import {
  call,
  jsxKey,
  member,
  modulePath,
  ViewSource,
} from "./state-lint-source.ts";
import { property, type t } from "./syntax.ts";

const search = "packages/ui/components/SearchField.tsx";
const tooltip = "packages/ui/components/tooltip.ts";
const roleFields =
  /^(?:(?:attr|prop|bool):)?(?:role|aria-?(?:controls|expanded))$/i;

function fromSearch(file: ViewSource, node: t.Node): boolean {
  const origin = file.importOrigin(node);
  return origin?.module === search && origin.name === "default" &&
    !origin.keys.length;
}

function expression(attr: t.JSXAttribute | undefined): t.Node | undefined {
  return attr?.value?.type === "JSXExpressionContainer"
    ? attr.value.expression
    : attr?.value ?? undefined;
}

function rendererInput(file: ViewSource): t.JSXOpeningElement | undefined {
  const exports = file.tree.program.body.filter((node) =>
    node.type === "ExportDefaultDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration"
  );
  if (exports.length !== 1 || exports[0].type !== "ExportDefaultDeclaration") {
    return;
  }
  const fn = exports[0].declaration;
  if (
    fn.type !== "FunctionDeclaration" || fn.params[0]?.type !== "Identifier"
  ) return;
  const parameter = fn.params[0];
  const inputs = file.all.filter((node) =>
    node.type === "JSXOpeningElement" &&
    node.name.type === "JSXIdentifier" && node.name.name === "input" &&
    file.live(node)
  );
  if (inputs.length !== 1 || file.function(inputs[0]) !== fn) return;
  const input = inputs[0] as t.JSXOpeningElement;
  const fields = new Map<string, t.JSXAttribute>();
  for (const attr of input.attributes) {
    if (attr.type === "JSXSpreadAttribute") {
      const help = call(attr.argument) &&
        file.importOrigin(attr.argument.callee);
      // The real tooltip() returns only aria-description and data-otk-tooltip.
      if (
        !help || help.module !== tooltip || help.name !== "tooltip" ||
        help.keys.length
      ) return;
    } else {
      const key = jsxKey(attr);
      if (
        roleFields.test(key) && (fields.has(key) ||
          !["role", "aria-controls", "aria-expanded"].includes(key))
      ) return;
      fields.set(key, attr);
    }
  }
  const portRead = (node: t.Node | undefined, key: string) => {
    const ref = file.ref(node);
    return ref?.node.type === "Identifier" &&
      file.origin(ref.node)?.declaration === parameter &&
      ref.keys.join(".") === key;
  };
  const absent = (node: t.Node) => file.global(node) === "undefined";
  const role = expression(fields.get("role"));
  const expanded = expression(fields.get("aria-expanded"));
  const controls = expression(fields.get("aria-controls"));
  if (
    role?.type !== "ConditionalExpression" ||
    !portRead(role.test, "combobox") ||
    file.staticKey(role.consequent) !== "combobox" || !absent(role.alternate) ||
    controls?.type !== "OptionalMemberExpression" || !controls.optional ||
    !portRead(controls, "combobox.controls") ||
    expanded?.type !== "ConditionalExpression" ||
    !portRead(expanded.test, "combobox") ||
    !absent(expanded.alternate) ||
    expanded.consequent.type !== "ConditionalExpression"
  ) return;
  const state = expanded.consequent;
  if (
    !portRead(state.test, "combobox.expanded") ||
    file.staticKey(state.consequent) !== "true" ||
    file.staticKey(state.alternate) !== "false"
  ) return;
  const active = expression(fields.get("aria-activedescendant"));
  const autocomplete = expression(fields.get("aria-autocomplete"));
  if (
    active && (!portRead(active, "combobox.active") ||
      active.type !== "OptionalMemberExpression" || !active.optional)
  ) return;
  if (
    autocomplete && (autocomplete.type !== "ConditionalExpression" ||
      !portRead(autocomplete.test, "combobox") ||
      file.staticKey(autocomplete.consequent) !== "list" ||
      !absent(autocomplete.alternate))
  ) return;
  const portReads = [
    role.test,
    controls,
    expanded.test,
    state.test,
    active,
    autocomplete?.type === "ConditionalExpression"
      ? autocomplete.test
      : undefined,
  ];
  // No writes, effects, or passing the port to an opaque function. In the
  // renderer the props object is used only by ordinary member reads.
  if (
    file.all.some((node) => {
      if (
        node.type !== "Identifier" || node === parameter || !file.live(node) ||
        file.binding(node.name, node)?.declaration !== parameter
      ) return false;
      const parent = file.parent.get(node);
      if (!member(parent) || parent.object !== node) return true;
      let outer: t.Node = parent;
      let next = file.parent.get(outer);
      while (member(next) && next.object === outer) {
        outer = next;
        next = file.parent.get(outer);
      }
      return next?.type === "AssignmentExpression" && next.left === outer ||
        next?.type === "UpdateExpression" ||
        next?.type === "UnaryExpression" && next.operator === "delete" ||
        file.key(parent) === "combobox" && !portReads.includes(outer);
    })
  ) return;
  return input;
}

type Site = { node: t.Node; operation: string };

export function sharedSearchProof(files: ReadonlyMap<string, ViewSource>) {
  const file = files.get(search);
  const input = file && rendererInput(file);
  const rejected = new Map<ViewSource, Site[]>();
  const pending = new Map<ViewSource, Site[]>();
  let witnessed = false;
  function report(file: ViewSource, node: t.Node, operation: string) {
    const sites = rejected.get(file) ?? [];
    sites.push({ node, operation });
    rejected.set(file, sites);
  }
  function defer(file: ViewSource, node: t.Node, operation: string) {
    const sites = pending.get(file) ?? [];
    sites.push({ node, operation });
    pending.set(file, sites);
  }
  function rendered(file: ViewSource, node: t.JSXOpeningElement) {
    return file.path === search && node === input;
  }
  function checkedPort(
    file: ViewSource,
    node: t.JSXOpeningElement,
    prove: (controls: t.Node, expanded: t.Node) => boolean,
  ) {
    if (!fromSearch(file, node.name) || !file.live(node)) return;
    const port = node.attributes.find((attr): attr is t.JSXAttribute =>
      attr.type === "JSXAttribute" && jsxKey(attr) === "combobox"
    );
    if (
      node.attributes.some((attr) =>
        attr.type === "JSXSpreadAttribute" ||
        roleFields.test(jsxKey(attr)) ||
        attr !== port && jsxKey(attr) === "combobox"
      )
    ) {
      report(file, port ?? node, "unowned search combobox");
      return;
    }
    if (!port) return;
    const values = portFields(file, expression(port));
    if (input && values && prove(values.controls, values.expanded)) {
      witnessed = true;
    } else report(file, port, "unowned search combobox");
  }
  function diagnostics(): [ViewSource, Site[]][] {
    const found = [...rejected];
    if (!witnessed || found.length) found.push(...pending);
    return found;
  }
  if (file) collectEscapes(files, report);
  return { rendered, checkedPort, defer, diagnostics };
}

function portFields(file: ViewSource, port: t.Node | undefined) {
  const ref = file.ref(port);
  if (ref?.keys.length !== 0 || ref.node.type !== "ObjectExpression") return;
  const object = ref.node;
  const fields = new Map<string, t.Node>();
  for (const entry of object.properties) {
    if (entry.type !== "ObjectProperty" && entry.type !== "ObjectMethod") {
      return;
    }
    const key = entry.computed
      ? file.staticKey(entry.key)
      : property(entry.key);
    if (!key || fields.has(key)) return;
    if (entry.type === "ObjectMethod") {
      if (
        entry.kind !== "get" || key !== "expanded" ||
        entry.body.body.length !== 1 ||
        entry.body.body[0].type !== "ReturnStatement" ||
        !entry.body.body[0].argument
      ) return;
      fields.set(key, entry.body.body[0].argument);
    } else {
      // An object allocated outside the JSX prop cannot cache expanded().
      if (key === "expanded" && object !== port) return;
      fields.set(key, entry.value);
    }
  }
  // If the object is aliased, none of its field values may have been changed
  // or escaped before JSX reads it. Only combobox attributes may use the alias.
  for (const node of file.all) {
    if (
      node.type !== "Identifier" || !file.live(node) ||
      file.ref(node)?.node !== object
    ) continue;
    const parent = file.parent.get(node);
    if (
      parent?.type === "VariableDeclarator" && parent.init === node &&
      parent.id.type === "Identifier" && file.origin(parent.id)?.value === node
    ) continue;
    const attr = parent?.type === "JSXExpressionContainer" &&
      file.parent.get(parent);
    const opening = attr && file.parent.get(attr);
    if (
      !attr || attr.type !== "JSXAttribute" || jsxKey(attr) !== "combobox" ||
      !opening || opening.type !== "JSXOpeningElement" ||
      !fromSearch(file, opening.name)
    ) return;
  }
  const controls = fields.get("controls"), expanded = fields.get("expanded");
  if (controls && expanded) return { controls, expanded };
}

function permittedReference(file: ViewSource, node: t.Node): boolean {
  const parent = file.parent.get(node);
  if (!parent) return false;
  if (
    parent.type === "JSXOpeningElement" || parent.type === "JSXClosingElement"
  ) {
    return parent.name === node;
  }
  if (
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportSpecifier" ||
    parent.type === "ExportSpecifier"
  ) return true;
  if (
    parent.type === "VariableDeclarator" && parent.init === node &&
    parent.id.type === "Identifier"
  ) return file.origin(parent.id)?.value === node;
  if (
    parent.type === "TSAsExpression" ||
    parent.type === "TSSatisfiesExpression" ||
    parent.type === "TSNonNullExpression" ||
    parent.type === "ParenthesizedExpression"
  ) {
    return permittedReference(file, parent);
  }
  return false;
}

function collectEscapes(
  files: ReadonlyMap<string, ViewSource>,
  report: (file: ViewSource, node: t.Node, operation: string) => void,
) {
  // Module objects can carry the renderer even without naming its export.
  const modules = new Set([search]);
  for (let next = modules.size, previous = 0; next !== previous;) {
    previous = next;
    for (const file of files.values()) {
      for (const node of file.tree.program.body) {
        if (
          (node.type === "ExportNamedDeclaration" ||
              node.type === "ExportAllDeclaration") &&
            node.source &&
            modules.has(modulePath(file.path, node.source.value)) ||
          node.type === "ExportNamedDeclaration" &&
            node.specifiers.some((spec) =>
              spec.type === "ExportSpecifier" && fromSearch(file, spec.local)
            )
        ) modules.add(file.path);
      }
    }
    next = modules.size;
  }
  for (const file of files.values()) {
    for (const node of file.all) {
      if (!file.live(node)) continue;
      if (
        node.type === "ImportExpression" ||
        call(node) && node.callee.type === "Import"
      ) {
        const source = node.type === "ImportExpression"
          ? node.source
          : node.arguments[0];
        const path = source && file.staticKey(source);
        if (path && modules.has(modulePath(file.path, path))) {
          report(file, node, "opaque search field reference");
        }
      }
      if (
        node.type !== "Identifier" && node.type !== "JSXIdentifier" &&
        node.type !== "JSXMemberExpression" && !member(node)
      ) continue;
      if (fromSearch(file, node)) {
        if (!permittedReference(file, node)) {
          report(file, node, "opaque search field reference");
        }
        continue;
      }
      const origin = file.importOrigin(node);
      if (origin?.name === "*" && modules.has(origin.module)) {
        const parent = file.parent.get(node);
        if (
          (member(parent) || parent?.type === "JSXMemberExpression") &&
            parent.object === node &&
            file.key(parent) !== undefined ||
          parent?.type === "ImportNamespaceSpecifier" ||
          permittedReference(file, node) &&
            parent?.type === "VariableDeclarator"
        ) continue;
        report(file, node, "opaque search field reference");
      }
    }
  }
}
