// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { literal, nodes, property, type t } from "./syntax.ts";

export const call = (
  n: t.Node | undefined | null,
): n is t.CallExpression | t.OptionalCallExpression =>
  n?.type === "CallExpression" || n?.type === "OptionalCallExpression";
export const member = (
  n: t.Node | undefined | null,
): n is t.MemberExpression | t.OptionalMemberExpression =>
  n?.type === "MemberExpression" || n?.type === "OptionalMemberExpression";
export const jsxKey = (n: t.JSXAttribute) =>
  n.name.type === "JSXNamespacedName"
    ? `${n.name.namespace.name}:${property(n.name.name)}`
    : n.name.name;

type Ref = { node: t.Node; keys: string[] };
type Origin = { module: string; name: string; keys: string[] };
type Reexport = { module: string; name: string } | { local: t.Node };
const originURL = (path: string) =>
  `file:///src/${path.split("/").map(encodeURIComponent).join("/")}`;

export function modulePath(path: string, spec: string): string {
  return spec.startsWith(".")
    ? decodeURIComponent(new URL(spec, originURL(path)).pathname.slice(5))
    : spec;
}

export class ViewSource extends Source {
  private readonly exports = new Map<string, Reexport>();
  private readonly stars: string[] = [];
  private readonly returns = new Map<t.Node, t.Node[]>();
  private readonly types = new Map<
    string,
    (t.TSInterfaceDeclaration | t.TSTypeAliasDeclaration)[]
  >();
  private readonly refs = new WeakMap<t.Node, Ref | undefined>();
  private readonly typeCache = new WeakMap<t.Node, t.TSType | undefined>();
  private readonly liveCache = new WeakMap<t.Node, boolean>();
  readonly domRefs = new Set<t.Identifier>();

  constructor(
    path: string,
    text: string,
    readonly files: ReadonlyMap<string, ViewSource>,
  ) {
    super(text, path);
    for (const n of this.all) {
      if (n.type === "ExportAllDeclaration") this.stars.push(n.source.value);
      if (n.type === "ExportNamedDeclaration") {
        for (const e of n.specifiers) {
          const name = property(e.exported);
          if (name === undefined) continue;
          if (e.type === "ExportSpecifier") {
            this.exports.set(
              name,
              n.source
                ? { module: n.source.value, name: property(e.local)! }
                : { local: e.local },
            );
          } else if (e.type === "ExportNamespaceSpecifier" && n.source) {
            this.exports.set(name, { module: n.source.value, name: "*" });
          }
        }
      } else if (n.type === "ReturnStatement" && n.argument) {
        const fn = this.function(n);
        if (fn && this.live(n)) {
          const values = this.returns.get(fn) ?? [];
          values.push(n.argument);
          this.returns.set(fn, values);
        }
      } else if (
        n.type === "TSInterfaceDeclaration" ||
        n.type === "TSTypeAliasDeclaration"
      ) {
        const declarations = this.types.get(n.id.name) ?? [];
        declarations.push(n);
        this.types.set(n.id.name, declarations);
      } else if (n.type === "JSXOpeningElement") {
        const ref = this.ref(this.attr(n, "ref"));
        if (ref?.node.type === "Identifier") {
          const binding = this.binding(ref.node.name, ref.node);
          if (binding) this.domRefs.add(binding.declaration);
        }
      }
    }
  }

  override live(n: t.Node): boolean {
    const cached = this.liveCache.get(n);
    if (cached !== undefined) return cached;
    const live = super.live(n);
    this.liveCache.set(n, live);
    return live;
  }

  ref(n: t.Node | undefined | null): Ref | undefined {
    if (!n) return;
    if (!this.refs.has(n)) this.refs.set(n, this.resolveRef(n, new Set()));
    return this.refs.get(n);
  }

  private resolveRef(
    n: t.Node | undefined | null,
    seen: Set<t.Node>,
  ): Ref | undefined {
    if (!n || seen.has(n)) return;
    seen.add(n);
    if (n.type === "Identifier" || n.type === "JSXIdentifier") {
      const origin = this.origin(n);
      if (origin?.value || origin?.pattern) {
        const fields = (origin.pattern?.keys ?? origin.suffix ?? []).map((k) =>
          typeof k === "string" ? k : this.staticKey(k)
        );
        if (fields.some((k) => k === undefined)) return { node: n, keys: [] };
        const ref = this.resolveRef(
          origin.pattern?.value ?? origin.value,
          seen,
        );
        if (ref) {
          return { node: ref.node, keys: [...ref.keys, ...fields as string[]] };
        }
      }
    } else if (
      member(n) || n.type === "JSXMemberExpression" ||
      n.type === "TSQualifiedName"
    ) {
      const key = n.type === "TSQualifiedName" ? n.right.name : this.key(n);
      const base = this.resolveRef(
        n.type === "TSQualifiedName" ? n.left : n.object,
        seen,
      );
      if (base && key !== undefined) {
        return { node: base.node, keys: [...base.keys, key] };
      }
    } else if (
      n.type === "JSXExpressionContainer" || n.type === "TSAsExpression" ||
      n.type === "TSTypeAssertion" ||
      n.type === "TSNonNullExpression" || n.type === "TSSatisfiesExpression" ||
      n.type === "ParenthesizedExpression"
    ) return this.resolveRef(n.expression, seen);
    return { node: n, keys: [] };
  }

  staticKey(n: t.Node): string | undefined {
    const ref = this.ref(n);
    if (ref?.keys.length !== 0) return;
    return ref.node.type === "NumericLiteral"
      ? String(ref.node.value)
      : literal(ref.node);
  }

  patternProperty(n: t.ObjectProperty): string | undefined {
    return n.computed ? this.staticKey(n.key) : property(n.key);
  }

  key(
    n: t.MemberExpression | t.OptionalMemberExpression | t.JSXMemberExpression,
  ): string | undefined {
    return "computed" in n && n.computed
      ? this.staticKey(n.property)
      : property(n.property);
  }

  private exportOrigin(
    module: string,
    name: string,
    keys: string[],
    seen: Set<string>,
  ): Origin {
    const path = modulePath(this.path, module);
    if (name === "*" && keys.length) {
      return this.exportOrigin(module, keys[0], keys.slice(1), seen);
    }
    const visit = `${path}:${name}`;
    const local = this.files.get(path);
    if (local && !seen.has(visit)) {
      seen.add(visit);
      const entry = local.exports.get(name);
      if (entry) {
        if ("local" in entry) {
          const value = local.importOrigin(entry.local, seen);
          if (value) return { ...value, keys: [...value.keys, ...keys] };
        } else return local.exportOrigin(entry.module, entry.name, keys, seen);
      }
      if (name !== "default" && !entry) {
        const origins = local.stars.flatMap((star) => {
          const target = this.files.get(modulePath(local.path, star));
          if (!target?.exports.has(name) && !target?.stars.length) return [];
          return [local.exportOrigin(star, name, keys, new Set(seen))];
        });
        if (origins.length === 1) return origins[0];
      }
    }
    return { module: path, name, keys };
  }

  importOrigin(
    n: t.Node | undefined | null,
    seen = new Set<string>(),
  ): Origin | undefined {
    const ref = this.ref(n);
    if (ref?.node.type !== "Identifier" && ref?.node.type !== "JSXIdentifier") {
      return;
    }
    const binding = this.origin(ref.node);
    if (!binding?.module || !binding.exportName) return;
    return this.exportOrigin(
      binding.module,
      binding.exportName,
      ref.keys,
      seen,
    );
  }

  global(n: t.Node | undefined | null): string | undefined {
    const ref = this.ref(n);
    if (
      ref?.node.type !== "Identifier" || this.binding(ref.node.name, ref.node)
    ) return;
    const keys = [ref.node.name, ...ref.keys];
    while (keys.length > 1 && /^(?:globalThis|window|self)$/.test(keys[0])) {
      keys.shift();
    }
    if (keys[0] === "document" && keys[1] === "defaultView") keys.splice(0, 2);
    return keys.join(".");
  }

  localFunction(n: t.Node | undefined | null): t.Node | undefined {
    const ref = this.ref(n);
    if (ref?.keys.length === 1 && ref.node.type === "ObjectExpression") {
      for (const p of ref.node.properties) {
        if (p.type === "SpreadElement") return;
        if (
          (p.computed ? this.staticKey(p.key) : property(p.key)) === ref.keys[0]
        ) {
          return p.type === "ObjectMethod" ? p : this.localFunction(p.value);
        }
      }
    }
    if (ref?.keys.length !== 0) return;
    if (ref.node.type === "Identifier" || ref.node.type === "JSXIdentifier") {
      return this.origin(ref.node)?.callable;
    }
    if (
      ref.node.type === "ArrowFunctionExpression" ||
      ref.node.type === "FunctionExpression"
    ) return ref.node;
  }

  output(fn: t.Node): t.Node[] {
    return fn.type === "ArrowFunctionExpression" &&
        fn.body.type !== "BlockStatement"
      ? [fn.body]
      : this.returns.get(fn) ?? [];
  }

  private typeField(
    type: t.TSType | undefined,
    key: string,
    seen: Set<t.Node>,
  ): t.TSType | undefined {
    if (!type || seen.has(type)) return;
    seen.add(type);
    if (type.type === "TSTypeLiteral") {
      return this.propertyType(type.members, key);
    }
    if (type.type === "TSIntersectionType" || type.type === "TSUnionType") {
      return type.types.map((n) => this.typeField(n, key, seen)).find(Boolean);
    }
    if (
      type.type !== "TSTypeReference" || type.typeName.type !== "Identifier"
    ) return;
    if (this.importOrigin(type.typeName)) {
      const origin = this.importOrigin(type.typeName);
      if (
        origin?.module === "solid-js" && origin.name === "Accessor" &&
        key === "()"
      ) {
        return type.typeParameters?.params[0];
      }
      return;
    }
    if (
      ["Readonly", "Extract"].includes(type.typeName.name) &&
      !this.types.has(type.typeName.name)
    ) {
      // Extract can remove alternatives but cannot manufacture a field.
      return this.typeField(type.typeParameters?.params[0], key, seen);
    }
    const declarations = this.types.get(type.typeName.name);
    if (!declarations) return;
    for (
      let scope: t.Node | undefined = type;
      scope;
      scope = this.parent.get(scope)
    ) {
      const inScope = declarations.filter((n) => this.scope(n) === scope);
      if (!inScope.length) continue;
      return inScope.map((n) =>
        n.type === "TSInterfaceDeclaration"
          ? this.propertyType(n.body.body, key)
          : this.typeField(n.typeAnnotation, key, seen)
      ).find(Boolean);
    }
  }

  private propertyType(members: readonly t.TSTypeElement[], key: string) {
    const field = members.find((n) =>
      n.type === "TSPropertySignature" &&
      (n.computed ? this.staticKey(n.key) : property(n.key)) === key
    );
    return field?.type === "TSPropertySignature"
      ? field.typeAnnotation?.typeAnnotation
      : undefined;
  }

  declaresType(name: string): boolean {
    return this.types.has(name);
  }

  typeOf(n: t.Node): t.TSType | undefined {
    if (!this.typeCache.has(n)) {
      this.typeCache.set(n, this.resolveType(n, new Set()));
    }
    return this.typeCache.get(n);
  }

  private resolveType(n: t.Node, seen: Set<t.Node>): t.TSType | undefined {
    if (seen.has(n)) return;
    seen.add(n);
    if (n.type === "Identifier") {
      // Declared type is evidence about a receiver, never a cast at its use site.
      // Written DOM refs retain receiver type, not alias authority.
      const declaration = this.binding(n.name, n)?.declaration;
      if (declaration?.typeAnnotation?.type === "TSTypeAnnotation") {
        return declaration.typeAnnotation.typeAnnotation;
      }
    }
    if (member(n)) {
      const key = this.key(n);
      if (key) {
        return this.typeField(this.resolveType(n.object, seen), key, new Set());
      }
    }
    if (call(n)) {
      const type = this.resolveType(n.callee, seen);
      if (type?.type === "TSFunctionType") {
        return type.typeAnnotation?.typeAnnotation;
      }
      const fn = this.localFunction(n.callee);
      const output = fn && this.output(fn);
      if (output?.length === 1) return this.resolveType(output[0], seen);
      return this.typeField(type, "()", new Set());
    }
    const ref = this.ref(n);
    if (!ref || ref.node === n) return;
    let type = this.resolveType(ref.node, seen);
    for (const key of ref.keys) type = this.typeField(type, key, new Set());
    return type;
  }

  /** Bounded lexical expression dependencies, not a general interpreter. Walk
   * local selector outputs, immutable aliases and inline callback bodies once. */
  *flow(root: t.Node | undefined | null): Iterable<t.Node> {
    const seen = new Set<t.Node>();
    const follow = function* (
      s: ViewSource,
      n: t.Node | undefined | null,
      depth: number,
    ): Generator<t.Node> {
      if (!n || depth > 8 || seen.has(n) || !s.live(n)) return;
      for (const part of nodes(n)) {
        if (seen.has(part) || !s.live(part)) continue;
        seen.add(part);
        yield part;
        if (part.type === "Identifier") {
          const parent = s.parent.get(part);
          if (member(parent) && parent.property === part && !parent.computed) {
            continue;
          }
          const ref = s.ref(part);
          if (ref?.node !== part && !ref?.keys.length) {
            yield* follow(s, ref?.node, depth + 1);
          }
        } else if (call(part)) {
          const fn = s.localFunction(part.callee);
          if (fn) {
            for (const result of s.output(fn)) {
              yield* follow(s, result, depth + 1);
            }
          }
        }
      }
    };
    yield* follow(this, root, 0);
  }

  // Direct component/method identity for a browser capability; nested
  // anonymous callbacks belong to their enclosing named effect.
  *functions(n: t.Node): Iterable<t.Node> {
    for (let fn = this.function(n); fn;) {
      yield fn;
      const parent = this.parent.get(fn);
      fn = parent && this.function(parent);
    }
  }

  functionName(fn: t.Node): string | undefined {
    if (fn.type === "FunctionDeclaration" || fn.type === "FunctionExpression") {
      if (fn.id) return fn.id.name;
    }
    if (fn.type === "ObjectMethod" || fn.type === "ClassMethod") {
      return property(fn.key);
    }
    const parent = this.parent.get(fn);
    if (
      parent?.type === "VariableDeclarator" && parent.id.type === "Identifier"
    ) return parent.id.name;
  }

  /** Follow a property declaration without losing the optional marker. */
  typedField(type: t.TSType | undefined, key: string) {
    const field = type?.type === "TSTypeLiteral" &&
      type.members.find((member) =>
        (member.type === "TSPropertySignature" ||
          member.type === "TSMethodSignature") &&
        (member.computed
            ? this.staticKey(member.key)
            : property(member.key)) === key
      );
    return field &&
        (field.type === "TSPropertySignature" ||
          field.type === "TSMethodSignature")
      ? {
        type: field.typeAnnotation?.typeAnnotation,
        optional: !!field.optional,
        method: field.type === "TSMethodSignature",
      }
      : undefined;
  }

  jsxValue(element: t.JSXOpeningElement, name: string): t.Node | undefined {
    const value = this.attr(element, name);
    return value?.type === "JSXExpressionContainer" ? value.expression : value;
  }

  /** The publication used by an immediate Solid child accessor, not fallback JSX. */
  jsxPublication(parameter: t.Node) {
    const fn = this.parent.get(parameter);
    if (fn?.type !== "ArrowFunctionExpression" || fn.params[0] !== parameter) {
      return;
    }
    const container = this.parent.get(fn);
    const element = container && this.parent.get(container);
    if (
      container?.type !== "JSXExpressionContainer" ||
      element?.type !== "JSXElement"
    ) return;
    const { openingElement: opening } = element;
    const owner = this.importOrigin(opening.name);
    if (owner?.module !== "solid-js" || owner.keys.length) return;
    if (owner.name === "Show" || owner.name === "Match") {
      return { source: this.jsxValue(opening, "when"), each: false };
    }
    if (owner.name === "For") {
      return { source: this.jsxValue(opening, "each"), each: true };
    }
  }
}
