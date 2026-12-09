// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { createRequestMetadata, type RpcMethod } from "@otk/protocol";
import { admissionClass, requestLane } from "../../core/requests/admission.ts";
import { literal, nodes, parse, property } from "./syntax.ts";

function capacityOwnerViolations(source: string): number[] {
  return source.split("\n").flatMap((line, offset) =>
    /(["'`])request\.capacity\1/.test(line) ? [offset + 1] : []
  );
}

Deno.test("read RPCs cannot emit the retired server load-refusal code", () => {
  const root = fromFileUrl(new URL("../../", import.meta.url));
  const directories = [
    "core/",
    "packages/harness/",
    "packages/harness-opencode-v1/",
    "packages/harness-opencode-v2-server/",
  ];
  const errors: string[] = [];
  for (const directory of directories) {
    for (const entry of Deno.readDirSync(join(root, directory))) {
      const file = directory + entry.name;
      if (entry.isDirectory && entry.name !== "tests") {
        directories.push(file + "/");
      } else if (
        entry.isFile && /\.ts$/.test(file) && !/_test\.ts$/.test(file)
      ) {
        const source = Deno.readTextFileSync(join(root, file));
        for (const line of capacityOwnerViolations(source)) {
          errors.push(`${file}:${line}`);
        }
      }
    }
  }
  assertEquals(errors, []);
});

Deno.test("the capacity audit rejects bypasses but allows actionable payload validation", () => {
  assertEquals(
    capacityOwnerViolations(
      `reject({ code: "request.capacity" })`,
    ),
    [1],
  );
  assertEquals(
    capacityOwnerViolations(
      `reject({ code: "request.payload-too-large" })`,
    ),
    [],
  );
});

Deno.test("user-initiated effects and selected/cache controls cannot use background admission", () => {
  const metadata = createRequestMetadata();
  for (const method of metadata.methods()) {
    if (metadata.get(method)?.kind !== "mutation") continue;
    // The executable inventory proves each shipped mutation is registered as
    // one of these effect policies, not a capacity-limited read or lease.
    for (const kind of ["local", "prepared-local", "native"] as const) {
      assertEquals(
        admissionClass(requestLane({ kind }, { method })),
        "interactive",
        method,
      );
    }
  }
  const selected = "tstv1-selected";
  const reads = [
    "inbox.get",
    "sessions.list",
    "session.get",
    "session.messages",
    "session.children",
    "storage.reconcile",
    "permission.list",
    "form.list",
    "session.outbox.check",
    "session.outbox.stopped",
    "terminal.list",
  ] satisfies RpcMethod[];
  for (const method of reads) {
    assertEquals(
      admissionClass(requestLane({ kind: "read" }, {
        method,
        selected,
        sessionID: selected,
      })),
      "interactive",
      method,
    );
  }
  assertEquals(
    admissionClass(requestLane({ kind: "read" }, {
      method: "session.messages",
      selected,
      sessionID: "tstv1-unrelated",
    })),
    "background",
  );
});

function bootstrapTargets(source: string, file: string): string[] {
  const ast = parse(source, file);
  const names = new Set<string>();
  for (const node of ast.program.body) {
    if (
      node.type !== "ImportDeclaration" ||
      !node.source.value.endsWith("/bootstrap-route.ts")
    ) continue;
    for (const specifier of node.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        property(specifier.imported) === "bootstrapAdmission"
      ) names.add(specifier.local.name);
    }
  }
  const targets: string[] = [];
  for (const node of nodes(ast)) {
    if (
      node.type !== "CallExpression" || node.callee.type !== "Identifier" ||
      !names.has(node.callee.name)
    ) continue;
    const target = literal(node.arguments[1]);
    assert(target, `${file}: bootstrap admission must name its method`);
    targets.push(target);
  }
  return targets;
}

function bootstrapRegistrations(source: string, file: string): string[][] {
  const registrations: string[][] = [];
  for (const node of nodes(parse(source, file))) {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression" ||
      property(node.callee) !== "register"
    ) continue;
    const [name, definition] = node.arguments;
    const target = literal(name);
    assert(target, `${file}: bootstrap registration must name its method`);
    assert(definition?.type === "ObjectExpression", target);
    const execution = definition.properties.find(
      (field) =>
        field.type === "ObjectProperty" &&
        property(field.key) === "execution",
    );
    assert(
      execution?.type === "ObjectProperty" &&
        execution.value.type === "CallExpression" &&
        execution.value.callee.type === "Identifier",
      `${target}: bootstrap registration must declare its execution policy`,
    );
    registrations.push([target, execution.value.callee.name]);
  }
  return registrations.sort();
}

Deno.test("reflected bootstrap routes register only interactive request methods", () => {
  const root = fromFileUrl(new URL("../../core/http/", import.meta.url));
  const inventory = [
    ["api/health/get.ts", "bootstrap.health", "read"],
    ["api/session/get.ts", "bootstrap.session", "read"],
    ["api/login/post.ts", "bootstrap.login", "native"],
    ["api/setup/post.ts", "bootstrap.setup", "native"],
    ["api/logout/post.ts", "bootstrap.logout", "native"],
  ] as const satisfies ReadonlyArray<
    readonly [
      string,
      RpcMethod,
      "read" | "native",
    ]
  >;
  const directories = [""];
  const routes: Record<string, string[]> = {};
  for (const directory of directories) {
    for (const entry of Deno.readDirSync(join(root, "routes", directory))) {
      const path = directory + entry.name;
      if (entry.isDirectory) directories.push(path + "/");
      else if (entry.isFile && path.endsWith(".ts")) {
        const file = join(root, "routes", path);
        const targets = bootstrapTargets(Deno.readTextFileSync(file), file);
        if (targets.length) routes[path] = targets;
      }
    }
  }
  assertEquals(
    routes,
    Object.fromEntries(inventory.map(([path, method]) => [path, [method]])),
  );
  const bootstrap = join(root, "bootstrap.ts");
  assertEquals(
    bootstrapRegistrations(Deno.readTextFileSync(bootstrap), bootstrap),
    inventory.map(([, method, kind]) => [method, `${kind}Execution`]).sort(),
  );
  for (const [path, method, kind] of inventory) {
    assertEquals(
      admissionClass(requestLane({ kind }, { method })),
      "interactive",
      path,
    );
  }
});

Deno.test("bootstrap audit follows the admission import and rejects opaque methods", () => {
  const file = "fixture.ts";
  const imports = `import {
    bootstrapAdmission as admit, bootstrapEvents
  } from "../bootstrap-route.ts";`;
  assertEquals(
    bootstrapTargets(
      `${imports} admit(service, "bootstrap.session", req);
        bootstrapEvents(service, req);`,
      file,
    ),
    ["bootstrap.session"],
  );
  assertThrows(
    () => bootstrapTargets(`${imports} admit(service, method, req);`, file),
    Error,
    "bootstrap admission must name its method",
  );
  assertEquals(
    bootstrapRegistrations(
      `registry.register("bootstrap.login", { execution: nativeExecution() });
       registry.register("bootstrap.session", { execution: readExecution() });`,
      file,
    ),
    [["bootstrap.login", "nativeExecution"], [
      "bootstrap.session",
      "readExecution",
    ]],
  );
});
