// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 6, rule 5: "Not sent" is written only for a typed terminal
// refusal, by the prompt owner's one transition, always with a reason.
import { assertEquals } from "@std/assert";
import { literal, nodes, parse, property, type t } from "./syntax.ts";

const owner = "packages/client/prompt-record.ts";

/** Each place outside `notSent` that writes `phase: "not-sent"`, and whether
 * `notSent` itself accepts a missing reason. */
export function notSentWriters(source: string, path: string): string[] {
  const found: string[] = [];
  const tree = parse(source, path);
  const writers = new Set<t.Node>();
  for (const node of nodes(tree)) {
    if (
      node.type === "FunctionDeclaration" && node.id?.name === "notSent"
    ) {
      const reason = node.params[1];
      const annotation = reason?.type === "Identifier"
        ? reason.typeAnnotation
        : undefined;
      if (
        !reason || reason.type !== "Identifier" || reason.optional ||
        annotation?.type !== "TSTypeAnnotation" ||
        annotation.typeAnnotation.type !== "TSStringKeyword"
      ) found.push(`${path}: notSent must require a reason`);
      for (const inner of nodes(node)) writers.add(inner);
    }
  }
  for (const node of nodes(tree)) {
    if (
      node.type === "ObjectProperty" && property(node.key) === "phase" &&
      literal(node.value) === "not-sent" && !writers.has(node)
    ) found.push(`${path}:${node.loc?.start.line}`);
  }
  return found;
}

async function clientSources(): Promise<[string, string][]> {
  const root = new URL("../../packages/client/", import.meta.url);
  const files: [string, string][] = [];
  for await (const entry of Deno.readDir(root)) {
    if (entry.isFile && entry.name.endsWith(".ts")) {
      const url = new URL(entry.name, root);
      files.push([
        `packages/client/${entry.name}`,
        await Deno.readTextFile(url),
      ]);
    }
  }
  return files;
}

Deno.test("addendum 6: only the prompt owner's notSent writes Not sent, with a reason", async () => {
  const found: string[] = [];
  let owned = false;
  for (const [path, source] of await clientSources()) {
    if (path === owner) owned = source.includes("function notSent(");
    found.push(...notSentWriters(source, path));
  }
  assertEquals(owned, true, "the owner's transition is present");
  assertEquals(found, []);
});

Deno.test("the check rejects a second writer and an optional reason", () => {
  const rejected = `
    function notSent(row, reason?: string) {
      return { ...row, phase: "not-sent" };
    }
    function elsewhere(row) {
      return { ...row, phase: "not-sent" };
    }
  `;
  assertEquals(notSentWriters(rejected, "fixture.ts"), [
    "fixture.ts: notSent must require a reason",
    "fixture.ts:6",
  ]);
  const owned = `
    function notSent(row, reason: string) {
      return { ...row, phase: "not-sent", reason };
    }
  `;
  assertEquals(notSentWriters(owned, "fixture.ts"), []);
});
