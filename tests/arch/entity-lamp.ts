// SPDX-License-Identifier: LGPL-3.0-only
import { Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

/** Only immutable caller inputs typed by the canonical owner can forward lamps.
 * Casts, local lookalike types, reassigned bindings and computed states do not
 * establish provenance. Trail construction itself is policed by trail-owner. */
function trailInputType(
  source: Source,
  node: t.Node | undefined,
): t.TSType | undefined {
  if (!node) return;
  if (node.type === "Identifier") {
    const access = source.access(node);
    if (!access || access.binding.value || access.binding.written) return;
    const scope = access.binding.scope;
    if (
      scope.type !== "FunctionDeclaration" &&
      scope.type !== "FunctionExpression" &&
      scope.type !== "ArrowFunctionExpression" &&
      scope.type !== "ObjectMethod" && scope.type !== "ClassMethod"
    ) return;
    const param = scope.params.find((param) =>
      param.type === "Identifier" &&
      source.binding(param.name, param) === access.binding
    );
    return param?.type === "Identifier" &&
        param.typeAnnotation?.type === "TSTypeAnnotation"
      ? param.typeAnnotation.typeAnnotation
      : undefined;
  }
  if (node.type === "CallExpression" && node.arguments.length === 0) {
    const type = trailInputType(source, node.callee);
    return type?.type === "TSFunctionType"
      ? type.typeAnnotation?.typeAnnotation
      : undefined;
  }
  if (node.type === "MemberExpression" && !node.computed) {
    const type = trailInputType(source, node.object);
    const name = property(node.property);
    const member = type?.type === "TSTypeLiteral"
      ? type.members.find((member) =>
        member.type === "TSPropertySignature" && property(member.key) === name
      )
      : undefined;
    return member?.type === "TSPropertySignature"
      ? member.typeAnnotation?.typeAnnotation
      : undefined;
  }
}

function canonicalTrailType(
  source: Source,
  type: t.TSType | undefined,
): boolean {
  if (type?.type === "TSIntersectionType") {
    return type.types.some((type) => canonicalTrailType(source, type));
  }
  if (type?.type !== "TSTypeReference") return false;
  const imported = source.imported(type.typeName);
  return imported?.module === "@otk/client" &&
    ["TrailCrumb", "TrailModel"].includes(imported.name);
}

export function selectorInput(
  source: Source,
  value: t.Node | undefined,
  selector: "lamp" | "sessionComposerLink",
  visited = new Set<t.Node>(),
): boolean {
  const resolved = source.value(value);
  if (!resolved || visited.has(resolved)) return false;
  visited.add(resolved);
  if (
    selector === "lamp" && resolved.type === "MemberExpression" &&
    !resolved.computed && property(resolved.property) === "status"
  ) {
    return canonicalTrailType(source, trailInputType(source, resolved.object));
  }
  if (resolved.type !== "CallExpression") return false;
  const origin = source.imported(resolved.callee);
  if (!origin && !resolved.arguments.length) {
    const accessor = source.value(resolved.callee);
    return accessor?.type === "ArrowFunctionExpression" &&
      accessor.params.length === 0 && accessor.body.type !== "BlockStatement" &&
      selectorInput(source, accessor.body, selector, visited);
  }
  // Calling the right function is not provenance if the caller constructs a
  // competing lamp, including through an immutable alias or a type assertion.
  const input = source.value(resolved.arguments[0]);
  if (input?.type === "ObjectExpression") return false;
  return origin?.name === selector &&
    ["@otk/client", "./entity-state.ts", "../entity-state.ts"].includes(
      origin.module,
    );
}
