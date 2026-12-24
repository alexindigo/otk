// SPDX-License-Identifier: LGPL-3.0-only
import { createOfflineDatabase } from "@otk/store";
import type { DatabaseSync } from "node:sqlite";

/** A table of the main database, with every name quoted. */
export interface TableLayout {
  name: string;
  table: string;
  columns: string[];
  /** A name for the hidden row number; none in a table without one. */
  rowNumber?: string;
  /** The key, qualified: a bare name could mean a result column instead. */
  order: string;
}

export function pragma(db: DatabaseSync, name: string): unknown {
  return Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0];
}

function quoteName(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableLayout(
  db: DatabaseSync,
  name: string,
  withoutRowid: boolean,
): TableLayout {
  const table = quoteName(name);
  const info = db.prepare(`PRAGMA table_xinfo(${table})`).all();
  if (info.some(({ hidden }) => Number(hidden) !== 0)) {
    throw new Error(`Cannot copy generated or hidden columns: ${name}`);
  }
  const names = info.map((column) => String(column.name));
  const columns = names.map(quoteName);
  if (withoutRowid) {
    const order = info.filter(({ pk }) => Number(pk) > 0)
      .sort((left, right) => Number(left.pk) - Number(right.pk))
      .map((column) => `${table}.${quoteName(String(column.name))}`).join(",");
    return { name, table, columns, order };
  }
  // A column can take any of these names; the others still work.
  const taken = new Set(names.map((column) => column.toLowerCase()));
  const rowNumber = ["rowid", "_rowid_", "oid"].find((id) => !taken.has(id));
  if (!rowNumber) throw new Error(`Cannot read the row numbers of ${name}`);
  return { name, table, columns, rowNumber, order: `${table}.${rowNumber}` };
}

/** Every table with rows of its own. Refuses what a copy cannot reproduce. */
export function tableLayouts(db: DatabaseSync): TableLayout[] {
  return db.prepare(
    "SELECT name,type,wr FROM pragma_table_list WHERE schema='main' AND type<>'view' ORDER BY name",
  ).all().flatMap(({ name: value, type, wr }) => {
    const name = String(value);
    // Written by creating the objects; its rows hold page numbers.
    if (name === "sqlite_schema") return [];
    if (
      type !== "table" ||
      name.startsWith("sqlite_") && name !== "sqlite_sequence"
    ) throw new Error(`Cannot copy this kind of table: ${name}`);
    return [tableLayout(db, name, Number(wr) === 1)];
  });
}

/** Rows as stored: the row number, then type and value of each column. Text is
 * read as its bytes, since a string would hide bytes that are not valid. */
export function* storedRows(
  db: DatabaseSync,
  { table, columns, rowNumber, order }: TableLayout,
): Generator<unknown[]> {
  const cells = [
    ...rowNumber ? [rowNumber] : [],
    ...columns.flatMap((column) => [
      `typeof(${column})`,
      `CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) ELSE ${column} END`,
    ]),
  ].map((cell, index) => `${cell} AS c${index}`);
  const query = db.prepare(
    `SELECT ${cells.join(",")} FROM ${table} ORDER BY ${order}`,
  );
  // Integers beyond 2^53 are legal in SQLite.
  query.setReadBigInts(true);
  for (const row of query.iterate()) yield Object.values(row);
}

function copyTable(
  source: DatabaseSync,
  target: DatabaseSync,
  layout: TableLayout,
): void {
  const { table, columns, rowNumber } = layout;
  const first = rowNumber ? 1 : 0;
  const values = columns.map((_, index) => {
    const at = first + 2 * index;
    const type = `?${at + 1}`, value = `?${at + 2}`;
    return `CASE ${type} WHEN 'text' THEN CAST(${value} AS TEXT) ELSE ${value} END`;
  });
  const put = target.prepare(
    `INSERT INTO ${table}(${
      [...rowNumber ? [rowNumber] : [], ...columns].join(",")
    }) VALUES(${[...rowNumber ? ["?1"] : [], ...values].join(",")})`,
  );
  for (const row of storedRows(source, layout)) {
    put.run(...row as Parameters<typeof put.run>);
  }
}

/** Rebuilds a database in a new file, in the format that can return freed
 * pages. VACUUM would need every Deno permission; the released binary has only
 * a few. Holds one row at a time. The caller must check the result. */
export function copyDatabase(source: DatabaseSync, path: string): void {
  const layouts = tableLayouts(source);
  using target = createOfflineDatabase(path, {
    pageSize: Number(pragma(source, "page_size")),
    encoding: String(pragma(source, "encoding")),
  });
  target.exec("PRAGMA foreign_keys=OFF; BEGIN");
  for (const name of ["user_version", "application_id"]) {
    target.exec(`PRAGMA ${name}=${pragma(source, name)}`);
  }
  function create(type: string): void {
    // SQLite makes objects without SQL and its own tables by itself.
    const objects = source.prepare(
      "SELECT sql FROM sqlite_schema WHERE type=? AND sql IS NOT NULL AND substr(name,1,7)<>'sqlite_' ORDER BY rowid",
    ).all(type);
    for (const { sql } of objects) target.exec(String(sql));
  }
  create("table");
  const sequence = "sqlite_sequence";
  for (const layout of layouts) {
    if (layout.name !== sequence) copyTable(source, target, layout);
  }
  const counters = layouts.find(({ name }) => name === sequence);
  if (counters) {
    // Last: the rows above moved the counters.
    target.exec(`DELETE FROM ${sequence}`);
    copyTable(source, target, counters);
  }
  // After the rows, so that no trigger runs for them.
  for (const type of ["index", "view", "trigger"]) create(type);
  target.exec("COMMIT");
}
