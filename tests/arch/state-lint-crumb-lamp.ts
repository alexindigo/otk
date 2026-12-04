// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, type ViewSource } from "./state-lint-source.ts";
import { property, type t } from "./syntax.ts";

const dir = "packages/ui/components/";
const title = "ProjectTabs.tsx", row = "CrumbRow.tsx", crumb = "Crumb.tsx";

function parameter(fn: t.Node, at: number) {
  const arg = "params" in fn ? fn.params[at] : undefined;
  return arg?.type === "AssignmentPattern" ? arg.left : arg;
}

function reads(
  source: ViewSource,
  value: t.Node | null | undefined,
  arg: t.Node | undefined,
  field = "",
): boolean {
  const ref = source.ref(value);
  if (arg?.type !== "Identifier" || ref?.node.type !== "Identifier") {
    return false;
  }
  const binding = source.binding(arg.name, arg);
  return !!binding && !binding.written &&
    binding === source.binding(ref.node.name, ref.node) &&
    ref.keys.join(".") === field;
}

function imported(
  source: ViewSource,
  value: t.Node,
  module: string,
  name: string,
) {
  const origin = source.importOrigin(value);
  return origin?.module === module && origin.name === name &&
    !origin.keys.length;
}

function sites(source: ViewSource, module: string, name = "default") {
  return source.all.filter((node): node is t.JSXOpeningElement =>
    node.type === "JSXOpeningElement" && source.live(node) &&
    imported(source, node.name, module, name)
  );
}

function field(source: ViewSource, jsx: t.JSXOpeningElement, name: string) {
  if (jsx.attributes.some((attr) => attr.type === "JSXSpreadAttribute")) return;
  if (
    jsx.attributes.filter((attr) =>
      attr.type === "JSXAttribute" && property(attr.name) === name
    ).length !== 1
  ) return;
  return source.jsxValue(jsx, name);
}

function publishedFunction(source: ViewSource, name: string) {
  return source.all.flatMap((node) =>
    node.type === "ExportNamedDeclaration" &&
      node.declaration?.type === "FunctionDeclaration" &&
      node.declaration.id?.name === name
      ? [node.declaration]
      : []
  )[0];
}

function defaultRender(source: ViewSource) {
  for (const node of source.all) {
    if (
      node.type === "ExportDefaultDeclaration" &&
      node.declaration.type === "FunctionDeclaration"
    ) {
      return node.declaration;
    }
  }
}

function record(value: t.Node) {
  if (value.type !== "ObjectExpression") return;
  const fields = new Map<string, t.Node>();
  let spread: t.Node | undefined;
  for (const part of value.properties) {
    if (part.type === "SpreadElement") {
      if (spread || fields.size) return;
      spread = part.argument;
    } else if (part.type === "ObjectProperty" && !part.computed) {
      const key = property(part.key);
      if (!key || fields.has(key)) return;
      fields.set(key, part.value);
    } else return;
  }
  return { spread, fields };
}

function coordinatorKeepsVerdict(source: ViewSource, name: string) {
  const fn = publishedFunction(source, name);
  if (!fn) return false;
  const input = parameter(fn, 0);
  const outputs = source.output(fn);
  return outputs.length > 0 && outputs.every((output) => {
    const data = record(output);
    if (
      !data || !reads(source, data.spread, input) ||
      data.fields.has("dependencies")
    ) return false;
    const light = source.ref(data.fields.get("light"));
    return light?.keys.length === 0 && call(light.node) &&
      imported(source, light.node.callee, "@otk/client", "lamp") &&
      light.node.arguments.length === 1 &&
      reads(source, light.node.arguments[0], input, "lamp");
  });
}

function onlyOutput(source: ViewSource, fn: t.Node | undefined) {
  const outputs = fn && source.output(fn);
  return outputs?.length === 1 ? outputs[0] : undefined;
}

function mappedRows(source: ViewSource, value: t.Node | undefined) {
  if (
    !call(value) || !member(value.callee) ||
    source.key(value.callee) !== "map" ||
    value.arguments.length !== 1
  ) return;
  const mapper = source.localFunction(value.arguments[0]);
  const bind = onlyOutput(source, mapper);
  if (
    !mapper || !call(bind) ||
    !reads(source, bind.arguments[0], parameter(mapper, 0))
  ) return;
  if (
    !imported(
      source,
      bind.callee,
      dir + "crumb-coordinator.ts",
      "bindCrumbItem",
    )
  ) return;
  const port = source.files.get(dir + "crumb-coordinator.ts");
  if (!port || !coordinatorKeepsVerdict(port, "bindCrumbItem")) return;
  return source.ref(value.callee.object);
}

function memoOutput(source: ViewSource, value: t.Node | undefined) {
  if (!call(value) || value.arguments.length) return;
  const ref = source.ref(value.callee);
  if (
    ref?.keys.length || !call(ref?.node) ||
    !imported(source, ref.node.callee, "solid-js", "createMemo")
  ) return;
  return onlyOutput(source, source.localFunction(ref.node.arguments[0]));
}

function coordinatorOutlet(source: ViewSource, jsx: t.JSXOpeningElement) {
  const snapshot = mappedRows(
    source,
    memoOutput(source, field(source, jsx, "items")),
  );
  if (snapshot?.keys.join(".") !== "crumbs" || !call(snapshot.node)) {
    return false;
  }
  const owner = source.ref(snapshot.node.callee);
  const nav = memoOutput(source, snapshot.node);
  const fn = source.function(jsx);
  if (
    !fn || !owner || !call(nav) || nav.arguments.length ||
    !reads(source, nav.callee, parameter(fn, 0), "model.taskNavigation")
  ) return false;
  const raw = source.ref(field(source, jsx, "actions"));
  if (raw?.keys.length !== 0) return false;
  const actions = record(raw.node);
  const visible = source.localFunction(actions?.fields.get("onVisible"));
  const mapped = mappedRows(source, onlyOutput(source, visible));
  if (
    !visible || mapped?.keys.length !== 0 ||
    !call(mapped.node) ||
    mapped.node.arguments.length !== 1 ||
    !reads(source, mapped.node.arguments[0], parameter(visible, 0))
  ) return false;
  const visibleAccess = source.ref(mapped.node.callee);
  if (
    visibleAccess?.keys.join(".") !== "visibleCrumbs" ||
    !call(visibleAccess.node) || visibleAccess.node.arguments.length
  ) return false;
  const same = source.ref(visibleAccess.node.callee);
  return same?.node === owner.node &&
    same.keys.join(".") === owner.keys.join(".");
}

function rowItem(source: ViewSource, jsx: t.JSXOpeningElement) {
  const use = field(source, jsx, "item");
  const fn = source.function(jsx);
  if (!fn) return false;
  const input = parameter(fn, 0);
  const parent = source.parent.get(fn);
  if (parent?.type !== "JSXExpressionContainer") return false;
  const site = source.parent.get(parent);
  const direct = site?.type === "JSXAttribute";
  const opening = direct
    ? source.parent.get(site)
    : site?.type === "JSXElement"
    ? site.openingElement
    : undefined;
  if (opening?.type !== "JSXOpeningElement") return false;
  const render = defaultRender(source);
  if (!render || ![...source.functions(opening)].includes(render)) return false;
  const props = parameter(render, 0);
  const measuring = field(source, jsx, "measure");
  if (direct) {
    const mode = property(site.name);
    if (
      measuring?.type !== "StringLiteral" ||
      measuring.value !== (mode === "measure" ? "full" : "compact")
    ) return false;
  } else if (
    jsx.attributes.some((attr) =>
      attr.type === "JSXAttribute" && property(attr.name) === "measure"
    )
  ) return false;
  if (!direct && imported(source, opening.name, "solid-js", "For")) {
    const each = field(source, opening, "each");
    const sameItems = reads(source, each, props, "items") ||
      call(each) && member(each.callee) &&
        source.key(each.callee) === "filter" &&
        reads(source, each.callee.object, props, "items");
    return sameItems && call(use) && !use.arguments.length &&
      reads(source, use.callee, input);
  }
  if (
    !imported(source, opening.name, dir + "OverflowRow.tsx", "default") ||
    !reads(source, field(source, opening, "items"), props, "items") ||
    !reads(
      source,
      field(source, opening, "presented"),
      props,
      "actions.onVisible",
    )
  ) return false;
  return direct
    ? ["measure", "compactMeasure"].includes(property(site.name) ?? "") &&
      field(source, opening, property(site.name)!) === fn &&
      reads(source, use, input)
    : call(use) && !use.arguments.length && reads(source, use.callee, input);
}

function approvedInputs(source: ViewSource) {
  const chrome = source.files.get(dir + title),
    lane = source.files.get(dir + row);
  if (!chrome || !lane) return false;
  const rows = sites(chrome, dir + row), items = sites(lane, dir + crumb);
  if (
    !rows.length || !items.length ||
    !rows.every((jsx) => coordinatorOutlet(chrome, jsx)) ||
    !items.every((jsx) => rowItem(lane, jsx))
  ) return false;
  for (const file of source.files.values()) {
    if (!file.path.startsWith("packages/ui/")) continue;
    if (
      file !== chrome && sites(file, dir + row).length ||
      file !== lane && sites(file, dir + crumb).length
    ) return false;
  }
  return true;
}

function presentationKeepsVerdict(source: ViewSource, name: string) {
  const fn = publishedFunction(source, name);
  const result = onlyOutput(source, fn);
  if (!fn || !result) return false;
  const item = parameter(fn, 0), measure = parameter(fn, 2);
  const data = record(result);
  if (!data || data.spread) return false;
  const light = data.fields.get("light"),
    count = data.fields.get("dependencies");
  if (
    light?.type !== "ConditionalExpression" ||
    count?.type !== "ConditionalExpression"
  ) return false;
  const neutral = source.ref(light.consequent)?.node;
  return reads(source, light.test, measure) &&
    reads(source, count.test, measure) &&
    neutral?.type === "StringLiteral" && neutral.value === "none" &&
    source.global(count.consequent) === "undefined" &&
    reads(source, light.alternate, item, "light") &&
    reads(source, count.alternate, item, "dependencies");
}

/** A proof shared by S4 and S19. No path or prop name alone grants provenance. */
export function verifiedCrumbLamp(
  source: ViewSource,
  jsx: t.JSXOpeningElement,
) {
  if (source.path !== dir + crumb) return false;
  const light = source.ref(field(source, jsx, "state"));
  const count = source.ref(field(source, jsx, "dependencies"));
  if (
    light?.keys.join(".") !== "light" ||
    count?.keys.join(".") !== "dependencies" ||
    !call(light.node) || !call(count.node) || light.node.arguments.length ||
    count.node.arguments.length
  ) return false;
  const accessor = source.localFunction(light.node.callee);
  if (!accessor || accessor !== source.localFunction(count.node.callee)) {
    return false;
  }
  const present = onlyOutput(source, accessor);
  if (
    !call(present) ||
    !imported(
      source,
      present.callee,
      dir + "crumb-presentation.ts",
      "crumbPresentation",
    )
  ) return false;
  const render = defaultRender(source);
  if (
    !render ||
    present.arguments.length !== 3 ||
    !reads(
      source,
      present.arguments[0],
      parameter(render, 0),
      "item",
    )
  ) return false;
  const test = present.arguments[2];
  if (
    test.type !== "UnaryExpression" || test.operator !== "!" ||
    test.argument.type !== "UnaryExpression" ||
    test.argument.operator !== "!" ||
    !reads(
      source,
      test.argument.argument,
      parameter(render, 0),
      "measure",
    )
  ) return false;
  const helper = source.files.get(dir + "crumb-presentation.ts");
  return !!helper && presentationKeepsVerdict(helper, "crumbPresentation") &&
    approvedInputs(source);
}
