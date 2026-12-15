// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

function hasInfo(
  source: Source,
  expression: t.Node | null | undefined,
): boolean {
  const value = source.value(expression ?? undefined);
  if (source.string(value) === "info") return true;
  if (value?.type === "ConditionalExpression") {
    return hasInfo(source, value.consequent) ||
      hasInfo(source, value.alternate);
  }
  if (value?.type === "LogicalExpression") {
    return hasInfo(source, value.left) || hasInfo(source, value.right);
  }
  return false;
}

function field(object: t.ObjectExpression, name: string) {
  return object.properties.find((part): part is t.ObjectProperty =>
    part.type === "ObjectProperty" && property(part.key) === name
  )?.value;
}

/** D95's terminal attention event is not an operation or an info-only toast. */
function terminalAttention(source: Source, object: t.ObjectExpression) {
  const parent = source.parent.get(object);
  const title = source.value(field(object, "title"));
  return source.path === "packages/client/notification-triggers.ts" &&
    parent?.type === "CallExpression" &&
    property(parent.callee) === "publishOutcome" &&
    !!field(object, "sessionRef") && !field(object, "operation") &&
    title?.type === "ConditionalExpression" &&
    source.string(title.consequent) === "Session interrupted" &&
    source.string(title.alternate) === "Session finished (outcome unknown)";
}

/** The failure presenter can describe an observation that cannot be delivered
 * as a terminal failure. Its production callers select a delivery kind. */
function failureObservation(source: Source, object: t.ObjectExpression) {
  const statement = source.parent.get(object);
  const block = statement && source.parent.get(statement);
  const owner = block && source.parent.get(block);
  return source.path === "packages/client/failure-features.ts" &&
    statement?.type === "ReturnStatement" &&
    owner?.type === "FunctionDeclaration" &&
    owner.id?.name === "presentFailureNote";
}

function informationalNotices(path: string, text: string): string[] {
  if (!text.includes("info")) return [];
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (
      (node.type === "CallExpression" ||
        node.type === "OptionalCallExpression") &&
      hasInfo(source, node.arguments[0])
    ) {
      const callee = source.value(node.callee);
      const name = callee?.type === "Identifier"
        ? source.binding(callee.name, callee)?.imported ?? callee.name
        : callee?.type === "MemberExpression" ||
            callee?.type === "OptionalMemberExpression"
        ? property(callee.property)
        : undefined;
      if (name === "operationNotice") return [`${path}: operationNotice`];
    }
    if (
      node.type === "ObjectExpression" && field(node, "title") &&
      hasInfo(source, field(node, "kind")) &&
      !terminalAttention(source, node) &&
      !failureObservation(source, node)
    ) return [`${path}: info note`];
    return [];
  });
}

Deno.test("D141: production has no informational notice producers", async () => {
  const allowlist: { path: string; producer: string; decision: string }[] = JSON
    .parse(
      await Deno.readTextFile(
        new URL("./notice-allowlist.json", import.meta.url),
      ),
    );
  const allowed = new Set(allowlist.map(({ path, producer, decision }) => {
    assert(/^D[1-9]\d*$/.test(decision), "A named user decision is required");
    return `${path}: ${producer}`;
  }));
  const violations = [...await productionSources()].flatMap(([path, text]) =>
    /\.[cm]?[jt]sx?$/.test(path) ? informationalNotices(path, text) : []
  );
  assertEquals(violations.filter((violation) => !allowed.has(violation)), []);
  assertEquals([...allowed].filter((item) => !violations.includes(item)), []);
});

Deno.test("D141: rejects explicit info reports and direct info notes, not inline readouts or choices", () => {
  assertEquals(
    informationalNotices(
      "fixture.ts",
      `
      import { operationNotice as make } from "@otk/client";
      const alias = make;
      const kind = failed ? "error" : "info";
      report(alias(kind, "Routine outcome"));
      const note = { id: "id", kind, title: "Routine outcome", actions: [] };
      hub.publish(note);
      center.raise("cause", { note: { kind: "info", title: "Fallback" } });
      report(make("conflict", "Choose a value"));
      render({ kind: "info", text: "Inline state" });
    `,
    ),
    [
      "fixture.ts: operationNotice",
      "fixture.ts: info note",
      "fixture.ts: info note",
    ],
  );
});
