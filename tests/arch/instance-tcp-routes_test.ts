// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nodes, parse, property } from "./syntax.ts";

const docker = "packages/harness-opencode-docker";
const owner = "tcp-routes.ts";

function routeBypasses(source: string, path: string): string[] {
  const violations = new Set<string>();
  for (const node of nodes(parse(source, path))) {
    if (
      (node.type === "MemberExpression" ||
        node.type === "OptionalMemberExpression") &&
      ["listen", "connect", "resolveDns", "getaddrinfo", "create_connection"]
        .includes(property(node) ?? "")
    ) violations.add("TCP socket or resolver outside route owner");
    const text = node.type === "StringLiteral"
      ? node.value
      : node.type === "TemplateElement"
      ? node.value.cooked ?? ""
      : "";
    if (/127\.0\.0\.1|0\.0\.0\.0|::1|\blocalhost\b/.test(text)) {
      violations.add("address policy outside route owner");
    }
    if (/^(?:-p|--publish|port)$/.test(text)) {
      violations.add("Podman publication outside route owner");
    }
    if (/\bsocket\.(?:getaddrinfo|create_connection|socket)\(/.test(text)) {
      violations.add("in-container connector outside route owner");
    }
  }
  return [...violations];
}

Deno.test("container TCP address, bind, and publication policy have one owner", () => {
  for (const entry of Deno.readDirSync(docker)) {
    if (!entry.isFile || !entry.name.endsWith(".ts") || entry.name === owner) {
      continue;
    }
    const path = `${docker}/${entry.name}`;
    assertEquals(routeBypasses(Deno.readTextFileSync(path), path), [], path);
  }
});

Deno.test("container TCP route guard rejects bypasses without banning PTYs or Unix signing", () => {
  const path = "fixture.ts";
  assertEquals(
    routeBypasses(
      'Deno["listen"]({ hostname: "127.0.0.1", port }); run(["-p", mapping]); `socket.create_connection(target)`;',
      path,
    ),
    [
      "TCP socket or resolver outside route owner",
      "address policy outside route owner",
      "Podman publication outside route owner",
      "in-container connector outside route owner",
    ],
  );
  assertEquals(
    routeBypasses(
      'spawn(["exec", "-it", id, "bash"]); broker.open({ home, path }); routes.open(destination);',
      path,
    ),
    [],
  );
});
