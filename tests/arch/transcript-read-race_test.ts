// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source } from "./analysis.ts";
import { type t } from "./syntax.ts";

function raceFailureEdges(text: string): string[] {
  const source = new Source(text, "transcript.ts");
  const sinks = new Set([
    "reportReadFailure",
    "reportOperation",
    "operationFailure",
    "failureValue",
    "readFailureNotice",
    "publishNotice",
    "retireReadNotice",
    "setTimeout",
    "schedule",
    "error",
    "pageError",
    "throw",
  ]);
  function isRaceBranch(parent: t.Node, child: t.Node): boolean {
    if (
      parent.type === "FunctionDeclaration" &&
      parent.id?.name === "reconcileSuperseded"
    ) return true;
    const test = parent.type === "IfStatement" && parent.consequent === child
      ? parent.test
      : parent.type === "SwitchCase"
      ? parent.test
      : undefined;
    if (!test || test.start == null || test.end == null) return false;
    return /\bisTranscriptSuperseded\s*\(|\bkind\s*===\s*["']superseded["']|^["']superseded["']$/
      .test(
        text.slice(test.start, test.end),
      );
  }
  const failures: string[] = [];
  for (const node of source.all) {
    const name = node.type === "ThrowStatement"
      ? "throw"
      : node.type === "AssignmentExpression" &&
          node.left.type === "MemberExpression" &&
          !node.left.computed && node.left.property.type === "Identifier"
      ? node.left.property.name
      : (node.type === "CallExpression" ||
          node.type === "OptionalCallExpression") &&
          node.callee.type === "Identifier"
      ? node.callee.name
      : undefined;
    if (!name || !sinks.has(name)) continue;
    let child = node, parent = source.parent.get(child);
    while (parent) {
      if (isRaceBranch(parent, child)) {
        failures.push(name);
        break;
      }
      child = parent;
      parent = source.parent.get(child);
    }
  }
  return failures;
}

Deno.test("transcript supersession cannot enter the failure or notice paths", async () => {
  assertEquals(
    raceFailureEdges(await Deno.readTextFile("packages/client/transcript.ts")),
    [],
  );
  assertEquals(
    raceFailureEdges(`
    if (outcome.kind === "superseded") reportReadFailure(outcome, title);
    function reconcileSuperseded(outcome) { reportOperation?.(operationFailure(outcome)); setTimeout(retry, 1); }
    switch (outcome.kind) { case "superseded": throw failureValue(outcome); }
    if (isTranscriptSuperseded(outcome)) draft.pageError = outcome;
  `),
    [
      "reportReadFailure",
      "reportOperation",
      "operationFailure",
      "setTimeout",
      "throw",
      "failureValue",
      "pageError",
    ],
  );
  assertEquals(
    raceFailureEdges(`
    if (isTranscriptSuperseded(outcome)) reconcileSuperseded(outcome);
    if (outcome.kind === "failed") reportReadFailure(outcome, title);
  `),
    [],
  );
});
