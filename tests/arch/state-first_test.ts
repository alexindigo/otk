// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { literal, nodes, parse, property, type t } from "./syntax.ts";
import baseline from "./state-first-baseline.json" with { type: "json" };

const event =
  /^on(Click|Input|KeyDown|Change|Pick|Choose|Select|Drop|Edit|Reveal)$/i;
const pending = /pending|busy|saving|submitting|replying|loading/i;
const stateFactory = new Set(["createSignal", "createStore", "useState"]);
type Finding = { rule: "B" | "C"; line: number; site: string };

function scan(source: string, path?: string): Finding[] {
  const all = [...nodes(parse(source, path))];
  const functions = new Map<string, t.Node>();
  for (const node of all) {
    if (node.type === "FunctionDeclaration" && node.id) {
      functions.set(node.id.name, node);
    }
    if (
      node.type === "VariableDeclarator" && node.id.type === "Identifier" &&
      node.init
    ) {
      functions.set(node.id.name, node.init);
    }
  }
  const findings: Finding[] = [];
  const report = (rule: Finding["rule"], node: t.Node, site: string) => {
    findings.push({ rule, line: node.loc!.start.line, site });
  };
  const inspect = (
    node: t.Node,
    handler: t.Node,
    name: string,
    seen = new Set<t.Node>(),
  ) => {
    if (handler.type === "Identifier") {
      handler = functions.get(handler.name) ?? handler;
    }
    if (
      ![
        "FunctionExpression",
        "FunctionDeclaration",
        "ArrowFunctionExpression",
        "ObjectMethod",
      ].includes(handler.type)
    ) return;
    if (seen.has(handler)) return;
    seen.add(handler);
    for (const child of nodes(handler)) {
      if (child.type === "AwaitExpression") {
        const call = child.argument;
        const operation = call.type === "CallExpression" ||
            call.type === "OptionalCallExpression"
          ? source.slice(call.callee.start!, call.callee.end!)
          : call.type;
        report("B", node, `${name}:${operation}`);
      } else if (
        child.type === "CallExpression" && child.callee.type === "Identifier"
      ) {
        const body = functions.get(child.callee.name);
        if (body) inspect(node, body, name, seen);
      }
    }
  };
  for (const node of all) {
    if (
      node.type === "JSXAttribute" &&
      node.value?.type === "JSXExpressionContainer"
    ) {
      const name = property(node.name);
      if (name && event.test(name)) inspect(node, node.value.expression, name);
    }
    if (node.type === "ObjectProperty" || node.type === "ObjectMethod") {
      const name = property(node.key);
      if (name && event.test(name)) {
        inspect(node, node.type === "ObjectProperty" ? node.value : node, name);
      }
    }
    if (
      node.type === "CallExpression" &&
      property(node.callee) === "addEventListener"
    ) {
      const [kind, handler] = node.arguments;
      const name = kind && literal(kind);
      if (name && handler && event.test(`on${name}`)) {
        inspect(node, handler, `on${name}`);
      }
    }
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "CallExpression" &&
      stateFactory.has(property(node.init.callee) ?? "")
    ) {
      const variable = node.id.type === "ArrayPattern"
        ? node.id.elements[0]
        : node.id;
      const name = variable && property(variable);
      if (name && pending.test(name)) report("C", node, name);
      const init = node.init.arguments[0];
      if (
        stateFactory.has("createStore") && init?.type === "ObjectExpression" &&
        property(node.init.callee) === "createStore"
      ) {
        for (const field of init.properties) {
          if (field.type !== "ObjectProperty") continue;
          const key = property(field.key);
          if (key && pending.test(key)) report("C", field, `${name}.${key}`);
        }
      }
    }
  }
  return findings;
}

function identity(item: Finding & { path: string }): string {
  return `${item.rule} ${item.path} ${item.site}`;
}

async function* sources(
  dir: string,
  extension = /\.tsx?$/,
): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (
      entry.isDirectory && entry.name !== "tests" &&
      entry.name !== "node_modules"
    ) {
      yield* sources(path, extension);
    } else if (entry.isFile && extension.test(path)) yield path;
  }
}

Deno.test("D85 B/C: no new waiting handlers or view-owned pending", async () => {
  const actual: (Finding & { path: string })[] = [];
  for await (const path of sources("packages/ui")) {
    for (const item of scan(await Deno.readTextFile(path), path)) {
      actual.push({ ...item, path });
    }
  }
  const expected = (baseline as (Finding & { path: string })[]).map(identity)
    .sort();
  assertEquals(
    actual.map(identity).sort(),
    expected,
    `Current sites (file and line):\n${
      JSON.stringify(
        actual.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line),
        null,
        2,
      )
    }`,
  );
});

Deno.test("D112: unsettled pulse has one stylesheet and the shield imports no owner", async () => {
  const leaf = "packages/ui/features/prompt/approvals.tsx";
  const source = await Deno.readTextFile(leaf);
  const imports = parse(source, leaf).program.body.flatMap((node) =>
    node.type === "ImportDeclaration" ? [node.source.value] : []
  );
  assertEquals(
    imports.filter((path) =>
      /@otk\/client|\/client\/|\/shell\/|footer-binding/.test(path)
    ),
    [],
  );
  for await (const filename of sources("packages/ui", /\.(?:tsx?|css)$/)) {
    if (/\/components\/Unsettled\.(tsx|css)$/.test(filename)) continue;
    const source = await Deno.readTextFile(filename);
    assertEquals(
      /\bis-unsettled\b|--unsettled-(?:from|to)\b|otk-unsettled-pulse\b/.test(
        source,
      ),
      false,
      filename,
    );
  }
});

Deno.test("D85 B/C: recognize pending signals and awaiting event handlers", () => {
  assertEquals(
    scan(`
    const click = async () => await owner.load();
    const [saving, setSaving] = createSignal(false);
    const [choice, setChoice] = createSignal(0);
    const button = <button onClick={click} onInput={(event) => owner.choose(event)} />;
    const menu = { onChoose: async () => await owner.save() };
  `),
    [
      { rule: "C", line: 3, site: "saving" },
      { rule: "B", line: 5, site: "onClick:owner.load" },
      { rule: "B", line: 6, site: "onChoose:owner.save" },
    ],
  );
});
