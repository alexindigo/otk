// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, sourceInventory } from "./analysis.ts";
import { literal, property, type t } from "./syntax.ts";

const methodName = /^[a-z][\w]*(?:\.[a-zA-Z][\w]*)+$/;

function fixtureRegistry(source: Source, call: t.Node): boolean {
  if (
    call.type !== "CallExpression" || call.callee.type !== "MemberExpression"
  ) {
    return false;
  }
  const object = call.callee.object;
  if (object.type !== "Identifier") return false;
  const annotation = source.binding(object.name, object)?.declaration
    .typeAnnotation;
  const type = annotation?.type === "TSTypeAnnotation"
    ? annotation.typeAnnotation
    : undefined;
  return type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    source.imported(type.typeName)?.name === "RpcRegistry";
}

function registered(
  sources: ReadonlyMap<string, string>,
  fixture = false,
): Set<string> {
  const names = new Set<string>();
  for (const [path, text] of sources) {
    if (!text.includes("RpcRegistry")) continue;
    const source = new Source(text, path);
    for (const call of source.calls("register")) {
      const receiver = source.name(call.callee);
      const arg = call.arguments[0];
      if (!arg) continue;
      // Ordinary feature and HTTP bootstrap registrations; saved branches
      // use a local wrapper typed as RpcRegistry["register"].
      const binding = source.binding("register", call);
      const annotation = binding?.declaration.typeAnnotation;
      const wrapper = annotation?.type === "TSTypeAnnotation"
        ? annotation.typeAnnotation
        : undefined;
      const wrapped = wrapper?.type === "TSIndexedAccessType" &&
        wrapper.objectType.type === "TSTypeReference" &&
        property(wrapper.objectType.typeName) === "RpcRegistry" &&
        wrapper.indexType.type === "TSLiteralType" &&
        literal(wrapper.indexType.literal) === "register";
      if (wrapped && source.function(call) === binding?.value) continue;
      if (
        receiver !== "rpc.register" && receiver !== "registry.register" &&
        !(receiver === "register" && wrapped) &&
        !(fixture && fixtureRegistry(source, call))
      ) continue;
      const fixed = literal(source.value(arg));
      if (fixed && methodName.test(fixed)) {
        names.add(fixed);
        continue;
      }
      // Feature registrars may enumerate a static family in a for/of, with
      // a literal tuple or a single interpolation (revert, program lifecycle).
      let scope = source.parent.get(call);
      while (scope && scope.type !== "ForOfStatement") {
        scope = source.parent.get(scope);
      }
      if (scope?.left.type === "VariableDeclaration") {
        const binding = scope.left.declarations[0]?.id;
        const list = source.value(scope.right);
        if (list?.type === "ArrayExpression") {
          const values = list.elements.map((item) =>
            literal(item?.type === "ArrayExpression" ? item.elements[0] : item)
          );
          const key = binding?.type === "ArrayPattern"
            ? property(binding.elements[0]!)
            : binding && property(binding);
          if (key && values.every((v) => v !== undefined)) {
            if (property(arg) === key) {
              for (const value of values) names.add(value!);
              continue;
            }
            if (
              arg.type === "TemplateLiteral" && arg.expressions.length === 1 &&
              property(arg.expressions[0]) === key
            ) {
              for (const value of values) {
                names.add(
                  `${arg.quasis[0].value.cooked}${value}${
                    arg.quasis[1].value.cooked
                  }`,
                );
              }
              continue;
            }
          }
        }
      }
      if (!fixture) {
        throw new Error(
          `${path}:${arg.loc?.start.line}: non-static RPC registration`,
        );
      }
    }
  }
  return names;
}

function references(source: Source): { name: string; line: number }[] {
  const result: { name: string; line: number }[] = [];
  const record = (candidate: t.Node | undefined | null) => {
    if (!candidate) return;
    const node = source.value(candidate);
    if (node?.type === "ArrayExpression") {
      for (const value of node.elements) record(value);
      return;
    }
    const name = literal(node);
    if (name && methodName.test(name)) {
      result.push({ name, line: candidate.loc!.start.line });
    }
  };
  const isMethod = (node: t.Node) => property(node) === "method";
  for (const node of source.all) {
    if (
      node.type === "BinaryExpression" &&
      ["===", "!==", "==", "!="].includes(node.operator)
    ) {
      if (isMethod(node.left)) record(node.right);
      if (isMethod(node.right)) record(node.left);
    } else if (node.type === "SwitchStatement" && isMethod(node.discriminant)) {
      for (const arm of node.cases) record(arm.test);
    } else if (node.type === "ObjectProperty" && isMethod(node.key)) {
      record(node.value);
    } else if (
      node.type === "CallExpression" || node.type === "OptionalCallExpression"
    ) {
      const member = property(node.callee);
      const name = source.name(node.callee);
      if (
        member === "rpc" || member === "product" ||
        /(?:^|\.)rpc\.(?:call|start|dispatch|prepare)$/.test(name ?? "")
      ) record(node.arguments[0]);
      if (
        member === "includes" && node.arguments[0] &&
        isMethod(node.arguments[0]) && node.callee.type === "MemberExpression"
      ) record(node.callee.object);
    }
  }
  return result;
}

// These packets deliberately do not use a shipped registry entry. Keep each
// exception scoped to its exact name and file; no namespace/file waivers.
const synthetic: Readonly<Record<string, readonly string[]>> = {
  "tests/browser/behavior/composer/draft-custody.spec.ts": [
    "test.refused-custody",
  ],
  "tests/browser/behavior/composer/notice-flow.spec.ts": [
    "test.refused-notice-probe",
  ],
  "tests/browser/behavior/composer/recall.spec.ts": [
    "fixture.history.unavailable",
  ],
  "tests/browser/behavior/revert/archive-fixture.ts": [
    "savedBranches.testUnavailable",
  ],
  "tests/unit/core/rpc_test.ts": ["extension.unknown"],
  // Synthetic store/receipt records and an external consumer's own method.
  "packages/store/tests/write-scope_test.ts": ["metadata.write"],
  "tests/reuse/request-receipts_test.ts": ["external.create"],
  "tests/reuse/ui-consumer/main.tsx": ["consumer.echo"],
};

Deno.test("test RPC names are registered by production", async () => {
  const server = await sourceInventory({ directories: ["core/"] });
  const names = registered(server);
  const tests = await sourceInventory({
    tests: true,
    directories: ["tests/", "packages/"],
    include: (path) => /(?:^|\/)tests\/.*\.[cm]?[jt]sx?$/.test(path),
  });
  const unknown: string[] = [];
  for (const [path, text] of tests) {
    const local = registered(new Map([[path, text]]), true);
    for (const { name, line } of references(new Source(text, path))) {
      if (
        !names.has(name) && !local.has(name) && !synthetic[path]?.includes(name)
      ) {
        unknown.push(`${path}:${line}: ${name}`);
      }
    }
  }
  assertEquals(unknown.sort(), [], "Unregistered RPC names in tests/fixtures");
});

Deno.test("RPC architecture check follows a registration rename and inspects untyped intercepts", () => {
  const stub = (name: string) =>
    new Map([[
      "core/example.ts",
      `
    function install(rpc: RpcRegistry) { rpc.register("${name}", handler); }
  `,
    ]]);
  const consumer = new Source(`
    const target = "tasks.createSession";
    wire(page, frame => frame.method === target ? { ...frame, params: {} } : frame);
    await state.product("tasks.createSession", params);
    send({ t: "request", method: "tasks.createSession", params });
    if (["tasks.createSession"].includes(frame.method)) return;
  `);
  const uses = references(consumer).map(({ name }) => name);
  assertEquals(uses, Array(4).fill("tasks.createSession"));
  assertEquals(
    uses.filter((name) => !registered(stub("tasks.createSession")).has(name)),
    [],
  );
  assertEquals(
    uses.filter((name) => !registered(stub("tasks.newSession")).has(name)),
    uses,
  );
});
