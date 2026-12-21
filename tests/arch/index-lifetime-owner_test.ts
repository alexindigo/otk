// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source } from "./analysis.ts";
import type { t } from "./syntax.ts";

function privateCall(node: t.Node): string | undefined {
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "ThisExpression" &&
    node.callee.property.type === "PrivateName"
  ) return node.callee.property.id.name;
}

function lifetimeInstallBypasses(source: Source): string[] {
  const installs = new Set([
    "reset",
    "installMetadata",
    "installDigest",
    "evict",
  ]);
  function enclosedByFence(node: t.Node) {
    let parent = source.parent.get(node);
    while (parent) {
      if (
        parent.type === "CallExpression" &&
        privateCall(parent) === "installLifetime"
      ) {
        const install = parent.arguments[3];
        return install?.start != null && install.end != null &&
          node.start! >= install.start && node.end! <= install.end;
      }
      parent = source.parent.get(parent);
    }
    return false;
  }
  return source.all.flatMap((node) => {
    const name = privateCall(node);
    if (!name || !installs.has(name) || enclosedByFence(node)) return [];
    const method = source.scope(source.scope(node));
    // A cache eviction does not certify a Directory deletion.
    if (
      name === "evict" && method.type === "ClassMethod" &&
      method.key.type === "Identifier" && method.key.name === "remove"
    ) return [];
    return [`${name}:${node.loc?.start.line}`];
  });
}

Deno.test("index installs authoritative lifetimes only through private admission", async () => {
  const path = "packages/harness/index.ts";
  const text = await Deno.readTextFile(
    new URL(`../../${path}`, import.meta.url),
  );
  assertEquals(lifetimeInstallBypasses(new Source(text, path)), []);
});

Deno.test("index lifetime guard rejects an install from a prepare callback", () => {
  const text = `class Index {
    #installDigest() {}
    #installLifetime() {}
    publish() { this.#installLifetime([], null, () => this.#installDigest()); }
  }`;
  assertEquals(lifetimeInstallBypasses(new Source(text)), ["installDigest:4"]);
});
