// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { parse, property, type t } from "./syntax.ts";

const creation = new Map([
  ["core/features/sessions.ts", "session.create"],
  ["core/features/task-create.ts", "tasks.createSession"],
]);

function inPermissionPreviewHandler(source: Source, port: t.Node): boolean {
  if (source.path !== "core/features/approvals.ts") return false;
  for (
    let node = source.parent.get(port);
    node;
    node = source.parent.get(node)
  ) {
    const definition = source.parent.get(node);
    if (definition?.type !== "ObjectExpression") continue;
    const registration = source.parent.get(definition);
    if (
      registration?.type === "CallExpression" &&
      registration.arguments[1] === definition &&
      source.name(registration.callee)?.endsWith(".register")
    ) {
      return source.name(registration.callee) === "rpc.register" &&
        source.string(registration.arguments[0]) === "permission.preview" &&
        (node.type === "ObjectProperty" || node.type === "ObjectMethod") &&
        !node.computed && property(node.key) === "handler";
    }
  }
  return false;
}

function placementAllowed(source: Source, port: t.Node): boolean {
  for (
    let node: t.Node | undefined = port;
    node;
    node = source.parent.get(node)
  ) {
    const parent = source.parent.get(node);
    const registration = parent?.type === "CallExpression" &&
      source.name(parent.callee)?.endsWith(".register");
    if (!registration) continue;
    const method = source.string(parent.arguments[0]);
    if (source.path === "core/features/project-edit.ts") {
      return method === "project.settings" || method === "project.update";
    }
    return creation.get(source.path) === method && method !== undefined &&
      (method !== "session.create" || rootCreationBranch(source, port, parent));
  }
  return source.path === "core/features/catalogs.ts";
}

function rootCreationBranch(
  source: Source,
  port: t.Node,
  registration: t.Node,
) {
  for (let node = port; node !== registration;) {
    const parent = source.parent.get(node);
    if (!parent) return false;
    if (
      parent.type === "ConditionalExpression" && parent.alternate === node &&
      source.name(parent.test) === "p.parentID"
    ) return true;
    node = parent;
  }
  return false;
}

// Match the handle's provenance and the guarded dispatch together. A check in
// a sibling branch, or a dispatch to an ID other than the validated runtime's,
// is not an owner witness. Deliberately fail closed if this route is reshaped.
function syntaxShape(node: t.Node): string {
  return JSON.stringify(
    node,
    (key, value) =>
      [
          "start",
          "end",
          "loc",
          "extra",
          "leadingComments",
          "innerComments",
          "trailingComments",
        ].includes(key)
        ? undefined
        : value,
  );
}

const requestOwnerWitness = parse(`
  const [instance, generation, scope, id] = tuple;
  const runtime = typeof instance === "string"
    ? this.instances.get(instance)
    : undefined;
  const owner = runtime?.publication();
  if (runtime && owner?.active() && owner.generation === generation &&
      scope === kind && typeof id === "string" && id &&
      this.id(owner, kind, id) === handle) {
    const instance = runtime.descriptor.id;
    return { ...ctx.instanceTarget(instance), id, instance };
  }
`).program.body.map(syntaxShape);

function verifiedHandleOwner(source: Source, call: t.CallExpression): boolean {
  const branch = source.scope(call);
  const guard = source.parent.get(branch);
  if (guard?.type !== "IfStatement" || guard.consequent !== branch) {
    return false;
  }
  const block = source.parent.get(guard);
  if (block?.type !== "BlockStatement") return false;
  const end = block.body.indexOf(guard) + 1;
  const start = end - requestOwnerWitness.length;
  if (start < 0) return false;
  let method = source.scope(block);
  while (method.type === "BlockStatement") method = source.scope(method);
  const body = source.parent.get(method);
  const owner = body && source.parent.get(body);
  return method.type === "ClassMethod" && !method.computed &&
    property(method.key) === "route" && owner?.type === "ClassDeclaration" &&
    owner.id?.name === "RequestHandles" &&
    requestOwnerWitness.every((step, i) =>
      step === syntaxShape(block.body[start + i])
    );
}

function namedInstanceAllowed(source: Source, port: t.Node): boolean {
  const call = source.parent.get(port);
  if (call?.type !== "CallExpression" || call.callee !== port) return false;
  const argument = source.value(call.arguments[0]);
  // Explicit native catalog/provider scope, or a previously pinned/receipted
  // admission. No project selection can be used as an instance witness.
  switch (source.path) {
    case "core/features/catalogs.ts":
    case "core/features/providers.ts":
      return source.name(argument) === "instance";
    case "core/features/approvals.ts":
      return source.name(argument) === "instance" &&
        inPermissionPreviewHandler(source, port);
    case "core/features/request-handles.ts":
      return verifiedHandleOwner(source, call);
    case "core/features/placed-target.ts":
      return source.name(argument) === "ctx.execution.instanceID" ||
        argument?.type === "LogicalExpression" && argument.operator === "??" &&
          source.name(argument.left) === "record.scope_instance" &&
          source.name(argument.right) === "undefined";
    default:
      return false;
  }
}

function sessionPlacementErrors(source: Source): string[] {
  return source.all.flatMap((node) => {
    if (
      node.type === "ObjectProperty" &&
      source.parent.get(node)?.type === "ObjectPattern"
    ) {
      const name = node.computed ? source.string(node.key) : property(node.key);
      return name &&
          ["placedTarget", "preparePlacedTarget", "instanceTarget"].includes(
            name,
          )
        ? [`Borrow port at its explicit owner: ${name}`]
        : [];
    }
    if (
      node.type !== "MemberExpression" &&
      node.type !== "OptionalMemberExpression"
    ) return [];
    const name = node.computed
      ? source.string(node.property)
      : property(node.property);
    const allowed = name === "placedTarget" || name === "preparePlacedTarget"
      ? placementAllowed(source, node) ||
        name === "placedTarget" && inPermissionPreviewHandler(source, node)
      : name !== "instanceTarget" || namedInstanceAllowed(source, node);
    return allowed ? [] : [
      `${source.path}:${node.loc?.start.line}: ${name} is not an existing-session owner`,
    ];
  });
}

Deno.test("session RPC features use admitted or witnessed instance targets, not placement", async () => {
  const sources = [...await productionSources()].filter(([name]) =>
    name.startsWith("core/features/")
  );
  assert(sources.some(([name]) => name === "core/features/layout.ts"));
  assertEquals(
    sources.flatMap(([path, text]) =>
      sessionPlacementErrors(new Source(text, path))
    ),
    [],
  );
});

Deno.test("session placement guard permits root creation and receipt witnesses only in their scope", () => {
  for (
    const [path, snippet] of [
      [
        "core/features/prompt.ts",
        'rpc.register("session.prompt", { handler: (ctx, p) => ctx.sessionTarget(p.sessionID) });',
      ],
      [
        "core/features/sessions.ts",
        'rpc.register("session.create", { handler: (ctx, p) => p.parentID ? ctx.sessionTarget(p.parentID) : ctx.placedTarget(p) });',
      ],
      [
        "core/features/placed-target.ts",
        "function resume(ctx, record) { return ctx.instanceTarget(record.scope_instance ?? undefined); }",
      ],
    ]
  ) assertEquals(sessionPlacementErrors(new Source(snippet, path)), []);
  for (
    const [path, snippet] of [
      [
        "core/features/prompt.ts",
        'rpc.register("session.prompt", { handler: (ctx, p) => ctx.placedTarget(p) });',
      ],
      [
        "core/features/prompt.ts",
        "function prompt(ctx, p) { const { preparePlacedTarget: use } = ctx; return use(p); }",
      ],
      [
        "core/features/prompt.ts",
        'function prompt(ctx, p) { return ctx["instanceTarget"](p.directory); }',
      ],
      [
        "core/features/sessions.ts",
        'rpc.register("session.create", { handler: (ctx, p) => p.parentID ? ctx.placedTarget(p) : ctx.sessionTarget(p.id) });',
      ],
      [
        "core/features/placed-target.ts",
        "function resume(ctx, record) { return ctx.instanceTarget(record.directory); }",
      ],
    ]
  ) assert(sessionPlacementErrors(new Source(snippet, path)).length, snippet);
});

Deno.test("only the directory permission preview handler may resolve a target without a session", () => {
  const path = "core/features/approvals.ts";
  const fixture =
    'rpc.register("permission.preview", { handler: (ctx, { directory, instance }) => instance ? ctx.instanceTarget(instance) : ctx.placedTarget({ directory }) });';
  assertEquals(sessionPlacementErrors(new Source(fixture, path)), []);
  for (
    const [snippet, count] of [
      [fixture.replace("permission.preview", "permission.auto"), 2],
      [fixture.replace("handler:", "params:"), 2],
      [
        fixture.replace(
          "instanceTarget(instance)",
          "instanceTarget(directory)",
        ),
        1,
      ],
      [fixture.replace("placedTarget", "preparePlacedTarget"), 1],
      [
        'rpc.register("permission.preview", { handler: () => rpc.register("permission.auto", { handler: (ctx, { instance }) => ctx.instanceTarget(instance) }) });',
        1,
      ],
      [
        "function preview(ctx, instance) { return ctx.instanceTarget(instance); }",
        1,
      ],
    ] as const
  ) {
    assertEquals(
      sessionPlacementErrors(new Source(snippet, path)).length,
      count,
      snippet,
    );
  }
});

Deno.test("request handles route only through their verified current owner", () => {
  const path = "core/features/request-handles.ts";
  const fixture = `class RequestHandles {
    route(ctx, kind, handle) {
      const tuple = JSON.parse(handle);
      const [instance, generation, scope, id] = tuple;
      const runtime = typeof instance === "string"
        ? this.instances.get(instance)
        : undefined;
      const owner = runtime?.publication();
      if (runtime && owner?.active() && owner.generation === generation &&
        scope === kind && typeof id === "string" && id &&
        this.id(owner, kind, id) === handle) {
        const instance = runtime.descriptor.id;
        return { ...ctx.instanceTarget(instance), id, instance };
      }
    }
  }`;
  assertEquals(sessionPlacementErrors(new Source(fixture, path)), []);
  const unverified = fixture.replace(/if \(runtime && .*?\) \{/s, "{");
  assert(unverified !== fixture);
  assertEquals(sessionPlacementErrors(new Source(unverified, path)).length, 1);
  for (
    const check of [
      "owner?.active() && ",
      "owner.generation === generation &&",
      "&&\n        this.id(owner, kind, id) === handle",
    ]
  ) {
    const unchecked = fixture.replace(check, "");
    assert(unchecked !== fixture);
    assertEquals(sessionPlacementErrors(new Source(unchecked, path)).length, 1);
  }
});
