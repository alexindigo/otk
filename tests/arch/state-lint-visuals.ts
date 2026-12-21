// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, ViewSource } from "./state-lint-source.ts";
import { type t } from "./syntax.ts";

const ui = "packages/ui/components/";
const client = "@otk/client";
const check = `${client}:ServerCheck`;
const notice = `${client}:ServerNotice`;
const connection = `${client}:ConnectionInput`;
const sidecar = `${client}:SidecarState`;
const extent = `${ui}work-log.ts:WorkExtent`;
const work = `${ui}work-log.ts:WorkRuns`;
const boundary = `${client}:BoundaryView`;
const link = "@otk/protocol:ComposerLinkState";
const request = `${client}:AttentionRequest`;
const requestTypes = new Set([
  "@otk/protocol:PermissionRequest",
  "@otk/protocol:QuestionRequest",
  "@otk/protocol:FormRequest",
]);

// Only these exact linted mounts are temporarily admitted (see README.md).
const pending = {
  paneHeroRestField2197: [
    "PaneHero.tsx",
    "PaneHero",
    '<DotSignal moving={props.signal === "loading"} field />',
  ],
  workTimeBar2198: [
    "WorkRunList.tsx",
    "WorkRow",
    "<WorkTimeBar extent={timing()?.extent} />",
  ],
} as const;

type Guard = { source: t.Node; yes: boolean };
type Expr = t.Node | undefined | null;

export function visuals(
  s: ViewSource,
  emit: (node: t.Node, operation: string) => void,
) {
  function origin(n: Expr) {
    const ref = s.importOrigin(n);
    return ref && !ref.keys.length ? `${ref.module}:${ref.name}` : undefined;
  }
  const inOwner = (n: t.Node, file: string, name: string) =>
    s.path === ui + file &&
    [...s.functions(n)].some((fn) => s.functionName(fn) === name);
  const sourceText = (n: t.Node) => s.text.slice(n.start!, n.end!);
  const parameter = (n: t.Node) => {
    if (n.type !== "Identifier") return;
    const binding = s.origin(n);
    return binding && !binding.value && "params" in binding.scope &&
        binding.scope.params.some((param) => param === binding.declaration)
      ? binding.declaration
      : undefined;
  };
  const immutableOutputs = (n: t.CallExpression | t.OptionalCallExpression) => {
    const ref = s.ref(n.callee);
    const fn = ref?.keys.length === 0 && call(ref.node) &&
        origin(ref.node.callee) === "solid-js:createMemo"
      ? s.localFunction(ref.node.arguments[0])
      : s.localFunction(n.callee);
    if (
      !fn ||
      (fn.type !== "ArrowFunctionExpression" &&
        fn.type !== "FunctionDeclaration" && fn.type !== "FunctionExpression" &&
        fn.type !== "ObjectMethod")
    ) return [];
    const result = s.output(fn);
    // Multi-statement functions need an unconditional terminal return. Do not
    // infer a helper's private control flow or silently ignore fallthrough.
    return fn.body.type !== "BlockStatement" ||
        fn.body.body.at(-1)?.type === "ReturnStatement"
      ? result
      : [];
  };
  function identity(n: Expr, depth = 0): string | undefined {
    if (!n || depth > 12) return;
    if (call(n)) {
      const outputs = immutableOutputs(n);
      if (outputs.length === 1) {
        return identity(outputs[0], depth + 1) ??
          `call:${identity(n.callee, depth + 1)}:${sourceText(n)}`;
      }
      const callee = identity(n.callee, depth + 1);
      if (callee && n.arguments.length === 0) return `${callee}()`;
      return;
    }
    const ref = s.ref(n);
    if (!ref) return;
    const root = ref.node;
    if (root.type === "Identifier") {
      const binding = s.origin(root);
      if (binding) return `${binding.declaration.start}:${ref.keys.join(".")}`;
    } else if (root !== n) {
      const base = identity(root, depth + 1);
      if (base) {
        return `${base}${ref.keys.length ? "." + ref.keys.join(".") : ""}`;
      }
    }
  }
  function same(a: Expr, b: Expr) {
    const id = identity(a);
    return !!id && id === identity(b);
  }
  function guardsAt(n: t.Node): Guard[] {
    const result: Guard[] = [];
    for (
      let leaf = n, parent = s.parent.get(n);
      parent;
      leaf = parent, parent = s.parent.get(parent)
    ) {
      if (
        (parent.type === "ConditionalExpression" ||
          parent.type === "IfStatement") &&
        (parent.consequent === leaf || parent.alternate === leaf)
      ) {
        result.push({ source: parent.test, yes: parent.consequent === leaf });
      }
      if (
        parent.type === "LogicalExpression" && parent.right === leaf &&
        parent.operator !== "??"
      ) {
        result.push({ source: parent.left, yes: parent.operator === "&&" });
      }
      if (
        parent.type === "JSXElement" && parent.children.some((child) =>
          child === leaf
        ) &&
        ["solid-js:Show", "solid-js:Match"].includes(
          origin(parent.openingElement.name) ?? "",
        )
      ) {
        const source = s.jsxValue(parent.openingElement, "when");
        if (source) result.push({ source, yes: true });
      }
      if (parent.type === "SwitchCase" && parent.test) {
        const owner = s.parent.get(parent);
        // A render returned directly from a non-fallthrough case.
        if (
          leaf.type === "ReturnStatement" && owner?.type === "SwitchStatement"
        ) {
          result.push({
            source: {
              type: "BinaryExpression",
              operator: "===",
              left: owner.discriminant,
              right: parent.test,
            },
            yes: true,
          });
        }
      }
    }
    return result;
  }
  function matches(
    guards: Guard[],
    test: (n: t.Node, yes: boolean) => boolean,
  ): boolean {
    const proves = (source: t.Node, yes: boolean, depth = 0): boolean => {
      if (depth > 12) return false;
      if (test(source, yes)) return true;
      if (source.type === "UnaryExpression" && source.operator === "!") {
        return proves(source.argument, !yes, depth + 1);
      }
      if (
        source.type === "LogicalExpression" &&
        (yes && source.operator === "&&" || !yes && source.operator === "||")
      ) {
        return proves(source.left, yes, depth + 1) ||
          proves(source.right, yes, depth + 1);
      }
      if (call(source)) {
        const out = immutableOutputs(source);
        return out.length === 1 && proves(out[0], yes, depth + 1);
      }
      const ref = s.ref(source);
      return !!ref && ref.node !== source && !ref.keys.length &&
        proves(ref.node, yes, depth + 1);
    };
    return guards.some(({ source, yes }) => proves(source, yes));
  }
  const present = (expr: t.Node, guards: Guard[]) =>
    matches(guards, (n, yes) => yes && same(n, expr));
  const discriminated = (
    object: t.Node,
    key: string,
    value: string,
    guards: Guard[],
    equals = true,
  ) =>
    matches(guards, (n, yes) => {
      if (
        n.type !== "BinaryExpression" || !["===", "!=="].includes(n.operator) ||
        (n.operator === "===" ? yes : !yes) !== equals
      ) return false;
      return [[n.left, n.right], [n.right, n.left]].some((
        [selected, literal],
      ) =>
        member(selected) && s.key(selected) === key &&
        same(selected.object, object) && s.staticKey(literal) === value
      );
    });

  function typed(
    type: t.TSType | undefined,
    wanted: string,
    keys: readonly string[],
    narrowed: boolean,
  ): boolean {
    if (!type) return false;
    if (type.type === "TSUnionType") {
      const variants = narrowed
        ? type.types.filter((v) =>
          v.type !== "TSUndefinedKeyword" && v.type !== "TSNullKeyword"
        )
        : type.types;
      return !!variants.length &&
        variants.every((v) => typed(v, wanted, keys, false));
    }
    if (type.type === "TSTypeReference") {
      const id = origin(type.typeName);
      if (!keys.length) {
        return id === wanted || wanted === connection && id === sidecar ||
          wanted === request && !!id && requestTypes.has(id);
      }
      if (keys[0] === "()" && id === "solid-js:Accessor") {
        return typed(
          type.typeParameters?.params[0],
          wanted,
          keys.slice(1),
          narrowed,
        );
      }
      if (
        keys[0] === "[]" && (id === "" || id === undefined) &&
        type.typeName.type === "Identifier" &&
        ["Array", "ReadonlyArray"].includes(type.typeName.name) &&
        !s.declaresType(type.typeName.name)
      ) {
        return typed(
          type.typeParameters?.params[0],
          wanted,
          keys.slice(1),
          narrowed,
        );
      }
      return false;
    }
    if (type.type === "TSArrayType" && keys[0] === "[]") {
      return typed(type.elementType, wanted, keys.slice(1), narrowed);
    }
    if (type.type === "TSTypeOperator" && type.operator === "readonly") {
      return typed(type.typeAnnotation, wanted, keys, narrowed);
    }
    if (type.type === "TSFunctionType" && keys[0] === "()") {
      return typed(
        type.typeAnnotation?.typeAnnotation,
        wanted,
        keys.slice(1),
        narrowed,
      );
    }
    if (!keys.length) return false;
    const [key, ...rest] = keys;
    const field = s.typedField(type, key);
    return !!field && (!field.optional || narrowed) &&
      (!field.method || rest.shift() === "()") &&
      typed(field.type, wanted, rest, narrowed);
  }

  function fact(
    n: Expr,
    wanted: string,
    guards: Guard[],
    keys: readonly string[] = [],
    depth = 0,
    borrow = false,
  ): boolean {
    if (!n || depth > 16) return false;
    const narrowed = borrow || present(n, guards);
    const recurse = (
      value: Expr,
      extra = keys,
      more = guards,
      selected = borrow,
    ) => fact(value, wanted, more, extra, depth + 1, selected);
    if (
      n.type === "TSAsExpression" || n.type === "TSNonNullExpression" ||
      n.type === "TSTypeAssertion"
    ) return false;
    if (
      n.type === "TSSatisfiesExpression" ||
      n.type === "ParenthesizedExpression" ||
      n.type === "JSXExpressionContainer"
    ) return recurse(n.expression);
    if (n.type === "ConditionalExpression") {
      return recurse(n.consequent, keys, [...guards, {
        source: n.test,
        yes: true,
      }]) &&
        (narrowed && missing(n.alternate) ||
          recurse(n.alternate, keys, [...guards, {
            source: n.test,
            yes: false,
          }]));
    }
    if (n.type === "LogicalExpression" && n.operator === "&&") {
      return narrowed &&
        recurse(n.right, keys, [...guards, { source: n.left, yes: true }]);
    }
    if (member(n)) {
      const key = s.key(n);
      if (
        key === "check" && wanted === check && !keys.length &&
        discriminated(n.object, "kind", "reachability", guards)
      ) {
        return fact(n.object, notice, guards, [], depth + 1);
      }
      if (key !== undefined) {
        return recurse(n.object, [key, ...keys], guards, narrowed);
      }
    }
    if (call(n)) {
      const port = origin(n.callee);
      if (port === `${client}:sessionComposerLink`) {
        return wanted === link && !keys.length;
      }
      if (port === `${client}:noteServerNotice`) {
        return wanted === notice && !keys.length && narrowed;
      }
      if (
        wanted === extent && keys.length === 1 && keys[0] === "extent" &&
        narrowed && member(n.callee) && s.key(n.callee) === "rowTime"
      ) {
        return fact(n.callee.object, work, guards, [], depth + 1);
      }
      const outputs = immutableOutputs(n);
      if (outputs.length) {
        return outputs.every((value) => recurse(value, keys, guards, narrowed));
      }
      return recurse(n.callee, ["()", ...keys], guards, narrowed);
    }
    // Inspect initializers before ref() strips assertions or computed patterns.
    if (n.type === "Identifier") {
      const binding = s.origin(n);
      if (binding?.value && !binding.pattern && !binding.suffix?.length) {
        return recurse(binding.value, keys, guards, narrowed);
      }
    }
    const ref = s.ref(n);
    if (ref && ref.node !== n) {
      return recurse(ref.node, [...ref.keys, ...keys], guards, narrowed);
    }
    const declaration = parameter(n);
    if (!declaration) return false;
    const slot = s.jsxPublication(declaration);
    if (slot && keys[0] === "()") {
      return recurse(
        slot.source,
        slot.each ? ["[]", ...keys.slice(1)] : keys.slice(1),
        guards,
        !slot.each,
      );
    }
    return typed(s.typeOf(n), wanted, keys, narrowed);
  }
  const missing = (n: t.Node) =>
    s.global(n) === "undefined" || n.type === "NullLiteral" ||
    n.type === "BooleanLiteral" && !n.value;

  function moving(n: Expr, guards: Guard[]): boolean {
    return n?.type === "BinaryExpression" && n.operator === "===" &&
      s.staticKey(n.right) === "running" &&
      fact(n.left, link, guards) &&
      matches(guards, (g, yes) =>
        g.type === "BinaryExpression" &&
        (g.operator === "!==" ? yes : g.operator === "===" && !yes) &&
        same(g.left, n.left) && s.staticKey(g.right) === "none");
  }
  const reads = (n: Expr, owner: string) =>
    [...s.flow(n)].some((part) => fact(part, owner, []));
  const hasFakeContent = (n: Expr): boolean => {
    const fn = s.localFunction(n);
    const results = fn ? s.output(fn) : n ? [n] : [];
    return results.some((value) => {
      const ref = s.ref(value);
      return ref?.node.type === "BooleanLiteral" && ref.node.value;
    });
  };
  function hasCheckRail(panel: t.JSXOpeningElement) {
    const element = s.parent.get(panel);
    // A rail hidden behind an inner condition does not justify the inset.
    // Mount the whole panel where the reachability fact is available instead.
    return element?.type === "JSXElement" && element.children.some((node) => {
      if (node.type !== "JSXElement") return false;
      const rail = node.openingElement;
      const variant = s.jsxValue(rail, "variant");
      return origin(rail.name) === `${ui}DotRail.tsx:default` &&
        !!variant && s.staticKey(variant) === "check" &&
        fact(s.jsxValue(rail, "check"), check, guardsAt(rail));
    });
  }

  for (const n of s.all) {
    if (n.type !== "JSXOpeningElement" || !s.live(n)) continue;
    const id = origin(n.name);
    const attr = (key: string) => s.jsxValue(n, key);
    const literal = (key: string) => {
      const node = attr(key);
      return node && s.staticKey(node);
    };
    const owner = s.localFunction(n.name);
    const local = owner && s.functionName(owner);
    let signal: string | undefined;
    let supported = false;
    const guards = () => guardsAt(n);
    const input = (key: string, type: string) =>
      fact(attr(key), type, guards());
    if (literal("class")?.split(/\s+/).includes("otk-server-check-screen")) {
      signal = "Reachability readout panel";
      supported = hasCheckRail(n);
    } else if (id === `${ui}DotRail.tsx:default`) {
      signal = "DotRail";
      if (literal("variant") === "check") {
        supported = input("check", check) && !attr("state") && !attr("charge");
      } else if (literal("variant") === "arrival") {
        supported = input("request", request) && !attr("state");
      } else if (inOwner(n, "LiveLink.tsx", "DotSignal")) {
        const state = attr("state");
        supported = !attr("variant") && !!state &&
          sourceText(state) === 'props.moving ? "running" : "idle"';
      } else if (inOwner(n, "Boundary.tsx", "Boundary")) {
        // The two trails join this boundary to its adjoining intervals. Their
        // unchanged idle paint marks that relation, not an absent status.
        const element = s.parent.get(n),
          line = element && s.parent.get(element);
        const lineClass = line?.type === "JSXElement" &&
          s.attr(line.openingElement, "class");
        supported = !!lineClass &&
          s.staticKey(lineClass) === "otk-boundary-line" &&
          ["start", "end"].includes(literal("flow") ?? "") &&
          reads(attr("state"), boundary);
      }
    } else if (id === `${ui}TakeoverHeader.tsx:default`) {
      signal = "Takeover header";
      supported = input("request", request);
    } else if (
      id === `${ui}LiveLink.tsx:DotSignal` ||
      s.path === `${ui}LiveLink.tsx` && local === "DotSignal"
    ) {
      signal = "DotSignal";
      supported = !n.attributes.some((a) =>
        a.type === "JSXAttribute" && a.name.type === "JSXIdentifier" &&
        a.name.name === "field"
      ) && moving(attr("moving"), guards());
    } else if (id === `${ui}LiveLink.tsx:default`) {
      signal = "LiveLink";
      supported = input("state", link);
    } else if (
      id === `${ui}ConnectionLight.tsx:default` ||
      id === `${ui}ConnectionBadge.tsx:default`
    ) {
      signal = id.includes("ConnectionLight")
        ? "ConnectionLight"
        : "ConnectionBadge";
      supported = input(
        signal === "ConnectionLight" ? "connection" : "sidecar",
        connection,
      );
    } else if (
      id === `${ui}WorkTimeBar.tsx:default` ||
      s.path === `${ui}WorkRunList.tsx` && local === "WorkTimeBar"
    ) {
      signal = "WorkTimeBar";
      supported = input("extent", extent);
    } else if (
      inOwner(n, "ServerCheck.tsx", "ServerCheck") &&
      local === "ReachabilityReadout"
    ) {
      signal = "ReachabilityReadout";
      supported = input("check", check);
    } else if (id === `${ui}ServerCheck.tsx:default`) {
      signal = "ServerCheck";
      supported = input("notice", notice);
    } else if (id === `${ui}Boundary.tsx:default`) {
      signal = "Boundary details";
      supported = input("view", boundary) &&
        !!s.localFunction(attr("hasDetails")) &&
        !hasFakeContent(attr("hasDetails"));
    } else if (
      id === `${ui}Disclosure.tsx:default` &&
      inOwner(n, "Boundary.tsx", "Boundary")
    ) {
      signal = "Boundary disclosure";
      supported = reads(attr("hasContent"), boundary) &&
        !hasFakeContent(attr("hasContent"));
    }
    if (
      signal && (!supported || n.attributes.some((a) =>
        a.type === "JSXSpreadAttribute"
      )) &&
      !Object.values(pending).some(([file, owner, jsx]) =>
        inOwner(n, file, owner) && sourceText(n) === jsx
      )
    ) {
      emit(n, signal);
    }
  }
}
