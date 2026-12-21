// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nodes, parse, property, type t } from "./syntax.ts";

const choices =
  /\bcatalogs\.(?:watch|demand|refresh)\b|catalog\.(?:chunk|snapshot)|(?:model|agent)-picker|Loading (?:models|agents)/i;
const threshold = /^toBe(?:Less|Greater)Than(?:OrEqual)?$/;

function readinessChecks(source: string, path: string): string[] {
  const errors: string[] = [];
  const catalogFile = /\/(?:catalogs?|model-picker)\.spec\.ts$/.test(path);
  for (const test of nodes(parse(source, path))) {
    if (test.type !== "CallExpression" || property(test.callee) !== "test") {
      continue;
    }
    const body = test.arguments.findLast((arg) =>
      arg.type === "ArrowFunctionExpression" ||
      arg.type === "FunctionExpression"
    );
    if (
      !body ||
      !(catalogFile || choices.test(source.slice(body.start!, body.end!)))
    ) continue;
    const statements = [...nodes(body)];
    const measured = new Set<string>();
    const timed = (value: t.Node): boolean =>
      [...nodes(value)].some((node) =>
        node.type === "Identifier" && measured.has(node.name) ||
        node.type === "MemberExpression" &&
          [
            "performance.now",
            "Date.now",
            "performance.timeOrigin",
            "performance.getEntriesByName",
          ]
            .includes(`${property(node.object)}.${property(node)}`)
      );
    // Follow local aliases, but do not treat all numeric assertions as clocks.
    for (let previous = -1; previous !== measured.size;) {
      previous = measured.size;
      for (const node of statements) {
        if (
          node.type === "VariableDeclarator" && node.id.type === "Identifier" &&
          node.init && timed(node.init)
        ) measured.add(node.id.name);
        if (
          node.type === "AssignmentExpression" &&
          node.left.type === "Identifier" &&
          timed(node.right)
        ) measured.add(node.left.name);
      }
    }
    for (const node of statements) {
      if (node.type !== "CallExpression") continue;
      const name = property(node.callee) ?? "";
      const at = `${path}:${node.loc?.start.line}`;
      if (
        name === "waitForTimeout" ||
        (name === "setTimeout" && (node.callee.type === "Identifier" ||
          node.callee.type === "MemberExpression" &&
            ["globalThis", "window"].includes(
              property(node.callee.object) ?? "",
            ))) ||
        name === "sleep"
      ) {
        errors.push(`${at}: fixed wait in a catalog readiness case`);
      } else if (
        threshold.test(name) && node.callee.type === "MemberExpression" &&
        (timed(node.callee.object) || node.arguments.some(timed))
      ) {
        errors.push(`${at}: stopwatch in a catalog readiness case`);
      }
    }
  }
  return errors;
}

Deno.test("composer and catalog browser cases await publication instead of time", async () => {
  const root = new URL("../browser/", import.meta.url);
  const errors: string[] = [];
  async function walk(dir: URL, prefix: string) {
    for await (const entry of Deno.readDir(dir)) {
      const path = `${prefix}/${entry.name}`;
      const url = new URL(path, root);
      if (entry.isDirectory) await walk(url, path);
      else if (entry.name.endsWith(".spec.ts")) {
        errors.push(...readinessChecks(await Deno.readTextFile(url), path));
      }
    }
  }
  for (const subtree of ["behavior", "contracts", "scale"]) {
    await walk(new URL(subtree, root), subtree);
  }
  assertEquals(errors.sort(), []);
});

Deno.test("catalog readiness audit rejects timers and elapsed bounds, not deadlines, metrics or row geometry", () => {
  const file = "behavior/composer/model-picker.spec.ts";
  assertEquals(
    readinessChecks(
      `test("choices", async () => {
    await page.waitForTimeout(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const start = performance.now();
    const elapsed = Date.now() - start;
    expect.soft(elapsed).toBeLessThan(2000);
  });`,
      file,
    ),
    [
      `${file}:2: fixed wait in a catalog readiness case`,
      `${file}:3: fixed wait in a catalog readiness case`,
      `${file}:6: stopwatch in a catalog readiness case`,
    ],
  );
  assertEquals(
    readinessChecks(
      `test("choices", async () => {
    test.setTimeout(60000);
    const start = performance.now();
    await expect.poll(() => catalog.state, { timeout: 6000 }).toBe("ready");
    record(performance.now() - start);
    expect(popup.right).toBeLessThanOrEqual(viewport.width);
  });`,
      file,
    ),
    [],
  );
});
