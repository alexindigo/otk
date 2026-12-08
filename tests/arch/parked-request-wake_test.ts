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
    const published = node.body.body.findIndex((statement) => {
      if (line < statement.loc!.start.line || line > statement.loc!.end.line) {
        return false;
      }
      const progress = statement.type === "ExpressionStatement"
        ? statement.expression
        : statement.type === "ReturnStatement"
        ? statement.argument
        : undefined;
      return progress?.type === "CallExpression" &&
        source.text.slice(progress.callee.start!, progress.callee.end!) ===
          "this.#progress";
    });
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

Deno.test("D85: returned durable park progress still follows registration", () => {
  const park = (register: string) =>
    `class Coordinator {
    #park(entry, harnessID) {
      ${register}
      return this.#progress(entry, { phase: "waiting", code: "backend-unavailable" });
    }
    #progress(entry, value) {}
  }`;
  assertEquals(
    unregisteredParks(owner, park("entry.parked = { harnessID };")),
    [],
  );
  assertEquals(unregisteredParks(owner, park("")), [4]);
});
