// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

// The generic SQLite implementation is not a serving-thread connection entry
// point. The runner owns the concrete constructor, not its composing entry.
const writerEntry = "packages/store/writer-runner.ts";
const workerRoot = "core/storage/durable-worker.ts";

function durableWriterViolations(text: string, path: string): string[] {
  if (!/(OtkDb|SqliteDb|node:sqlite|runWriterWorker)/.test(text)) return [];
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (node.type !== "NewExpression" && node.type !== "CallExpression") {
      return [];
    }
    const imported = source.imported(node.callee);
    if (node.type === "CallExpression") {
      return imported?.name === "runWriterWorker" && path !== workerRoot
        ? [
          `${path}:${node.loc?.start.line}: writer runner must start only in the worker entry`,
        ]
        : [];
    }
    if (imported?.name === "OtkDb" && path !== writerEntry) {
      return [
        `${path}:${node.loc?.start.line}: only the worker may open otk.db for writing`,
      ];
    }
    if (
      imported?.module === "node:sqlite" && imported.name === "DatabaseSync" &&
      path !== "packages/store/sqlite.ts" && !readOnlyConstructor(node)
    ) {
      return [
        `${path}:${node.loc?.start.line}: direct SQLite readers must be read-only`,
      ];
    }
    return [];
  });
}

function readOnlyConstructor(node: t.NewExpression): boolean {
  const options = node.arguments[1];
  if (options?.type !== "ObjectExpression") return false;
  // Literal options are auditable; a later spread or duplicate must not be
  // able to change the selected access mode.
  const access = options.properties.filter((entry) =>
    entry.type === "SpreadElement" || property(entry.key) === "readOnly"
  );
  return access.length === 1 && access[0].type === "ObjectProperty" &&
    !access[0].computed && access[0].value.type === "BooleanLiteral" &&
    access[0].value.value;
}

Deno.test("durable writer audit detects aliased and namespace constructors", () => {
  const text = `import {OtkDb as Db} from "@otk/store";
import * as store from "@otk/store";
new Db("/state");
new store.OtkDb("/state");
function unrelated(Db: new () => object) { return new Db(); }`;
  assertEquals(durableWriterViolations(text, "application.ts"), [
    "application.ts:3: only the worker may open otk.db for writing",
    "application.ts:4: only the worker may open otk.db for writing",
  ]);
});

Deno.test("production constructs the durable writer only in its worker", async () => {
  const violations = [];
  for (const [path, text] of await productionSources()) {
    violations.push(...durableWriterViolations(text, path));
  }
  assertEquals(violations, []);
});

Deno.test("raw SQLite reader cannot inherit writable defaults", () => {
  const text = `import {DatabaseSync as Sql} from "node:sqlite";
new Sql("otk.db", { readOnly: true });
new Sql("otk.db");
new Sql("otk.db", { readOnly: true, ...options });`;
  assertEquals(durableWriterViolations(text, "application.ts"), [
    "application.ts:3: direct SQLite readers must be read-only",
    "application.ts:4: direct SQLite readers must be read-only",
  ]);
});

Deno.test("serving code cannot invoke the writer runtime as a function", () => {
  const text = `import {runWriterWorker as own} from "@otk/store";
const run = own;
run(definition);`;
  assertEquals(durableWriterViolations(text, "application.ts"), [
    "application.ts:3: writer runner must start only in the worker entry",
  ]);
  assertEquals(durableWriterViolations(text, workerRoot), []);
});
