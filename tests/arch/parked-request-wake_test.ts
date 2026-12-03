// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";

const owner = "core/requests/coordinator.ts";

/** The registration and publication must be unconditional siblings in #park. */
function registeredAt(source: Source, line: number): boolean {
  return source.all.some((node) => {
    if (node.type !== "ClassPrivateMethod" || node.key.id.name !== "park") {
      return false;
    }
    const published = node.body.body.findIndex((statement) =>
      statement.type === "ExpressionStatement" &&
      statement.loc!.start.line <= line && line <= statement.loc!.end.line &&
      statement.expression.type === "CallExpression" &&
      source.text.slice(
          statement.expression.callee.start!,
          statement.expression.callee.end!,
        ) === "this.#progress"
    );
    return published > 0 &&
      node.body.body.slice(0, published).some((statement) =>
        statement.type === "ExpressionStatement" &&
        statement.expression.type === "AssignmentExpression" &&
        source.text.slice(
            statement.expression.left.start!,
            statement.expression.left.end!,
          ) === "entry.parked"
      );
  });
}

/** Backend-unavailable is a completed park, never an arbitrary progress hint. */
function unregisteredParks(path: string, text: string): number[] {
  if (!path.startsWith("core/") || !text.includes("backend-unavailable")) {
    return [];
  }
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (node.type !== "StringLiteral" || node.value !== "backend-unavailable") {
      return [];
    }
    const line = node.loc?.start.line ?? 0;
    return path === owner && registeredAt(source, line) ? [] : [line];
  });
}

Deno.test("D85: backend-unavailable may only be emitted by the wake registration owner", async () => {
  const failures: string[] = [];
  for (const [path, text] of await productionSources()) {
    failures.push(
      ...unregisteredParks(path, text).map((line) => `${path}:${line}`),
    );
  }
  assertEquals(failures, []);
});

Deno.test("D85: rejects a coordinator path that publishes waiting without parking", () => {
  assertEquals(
    unregisteredParks(
      owner,
      `class Coordinator {
    #age(entry) { this.#progress(entry, { phase: "waiting", code: "backend-unavailable" }) }
    #progress(entry, value) {}
  }`,
    ),
    [2],
  );
});

Deno.test("D85: rejects the park owner itself when it omits registration", () => {
  assertEquals(
    unregisteredParks(
      owner,
      `class Coordinator {
    #park(entry) { this.#progress(entry, { phase: "waiting", code: "backend-unavailable" }) }
    #progress(entry, value) {}
  }`,
    ),
    [2],
  );
});
