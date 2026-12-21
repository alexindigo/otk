// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, lintSources, verdict } from "./state-lint.ts";

const violations = (code: string, path = "web/src/Collection.tsx") =>
  inspect(new Map([[path, code]])).filter(({ rule }) => rule === "S12");

Deno.test("S12 blocks unrelated counts at collection publications and JSX ports", () => {
  const findings = violations(`
export function section(model) {
  const rows = model.list();
  const count = model.attention().count;
  return { rows, count };
}
export const render = (state) =>
  <Collection items={state.page('selected').rows} badge={state.page('other').count} />;
export const siblings = (state) =>
  <><CountBadge>{state.attention().count}</CountBadge><For each={state.page('selected').rows} /></>;
`);
  assertEquals(findings.map(({ operation }) => operation), [
    "count",
    "badge",
    "CountBadge",
  ]);
  assertEquals(verdict(findings, "report"), 1);
  assertEquals(verdict(findings, "fail"), 1);
});

Deno.test("S12 rejects issue 2.191: directory aggregate count published with empty launcher membership", () => {
  assertEquals(
    violations(
      `
function discovered(replica, keys) {
  const count = keys.reduce((sum, key) => sum + (replica.get(key)?.discovered?.roots ?? 0), 0);
  if (!count) return;
  return { kind: 'discovered', id: 'discovered', count, sessions: [] };
}
`,
      "packages/client/tabs.ts",
    ).map(({ operation }) => operation),
    ["count"],
  );
});

Deno.test("S12 admits cardinality and paired fields from one published boundary", () => {
  assertEquals(
    violations(`
export function section(model) {
  const rows = model.list();
  const count = rows.length;
  return { rows, count };
}
export const render = (state) => {
  const snapshot = () => state.page('selected');
  const alias = snapshot;
  const { rows, count } = alias();
  return <Collection items={rows} badge={count} />;
};
export const siblings = (state) =>
  <><CountBadge>{state.page('selected').count}</CountBadge><For each={state.page('selected').rows} /></>;
`),
    [],
  );
});

Deno.test("S12 accepts no split collection summary in production", async () => {
  const files = await lintSources();
  assertEquals(inspect(files).filter(({ rule }) => rule === "S12"), []);
});
