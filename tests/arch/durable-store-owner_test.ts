// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

const sqliteOwner = "packages/store/sqlite.ts";
const otkDbOwner = "packages/store/db.ts";

function sqliteOwnerViolations(text: string, path: string): string[] {
  if (!/node:sqlite/.test(text)) return [];
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (node.type !== "NewExpression") return [];
    const imported = source.imported(node.callee);
    if (
      imported?.module === "node:sqlite" && imported.name === "DatabaseSync" &&
      path !== sqliteOwner && !readOnlyConstructor(node)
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

Deno.test("packages/store/sqlite.ts is the sole writable DatabaseSync owner", async () => {
  const violations = [];
  for (const [path, text] of await productionSources()) {
    violations.push(...sqliteOwnerViolations(text, path));
  }
  assertEquals(violations, []);
});

Deno.test("raw SQLite reader cannot inherit writable defaults", () => {
  const text = `import {DatabaseSync as Sql} from "node:sqlite";
new Sql("otk.db", { readOnly: true });
new Sql("otk.db");
new Sql("otk.db", { readOnly: true, ...options });`;
  assertEquals(sqliteOwnerViolations(text, "application.ts"), [
    "application.ts:3: direct SQLite readers must be read-only",
    "application.ts:4: direct SQLite readers must be read-only",
  ]);
});

Deno.test("SqliteDb and OtkDb configure WAL, synchronous=NORMAL, and backgroundCheckpoint", async () => {
  const sqliteText = await Deno.readTextFile(sqliteOwner);
  assert(
    sqliteText.includes("PRAGMA journal_mode=WAL"),
    `${sqliteOwner}: SqliteDb must enable WAL mode`,
  );
  assert(
    sqliteText.includes('filename === "otk.db"') &&
      sqliteText.includes("PRAGMA synchronous=NORMAL"),
    `${sqliteOwner}: otk.db must configure PRAGMA synchronous=NORMAL`,
  );
  assert(
    sqliteText.includes("WalCheckpointController") &&
      sqliteText.includes("shouldSpawnCheckpointWorker"),
    `${sqliteOwner}: SqliteDb must wire the off-thread WAL checkpoint controller`,
  );

  const dbText = await Deno.readTextFile(otkDbOwner);
  assert(
    dbText.includes(
      "backgroundCheckpoint: options.backgroundCheckpoint ?? true",
    ),
    `${otkDbOwner}: OtkDb must default backgroundCheckpoint to true`,
  );
});
