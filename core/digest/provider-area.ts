// SPDX-License-Identifier: LGPL-3.0-only
import { join, resolve } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  DigestDb,
  digestWorkerDbOptions,
  type FeatureMigrations,
} from "@otk/store";

/** Reader cache storage stays under the instance's existing storage lifecycle. */
export function providerAreaPath(statePath: string, reader: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(reader)) {
    throw new TypeError("Invalid reader storage name");
  }
  return join(statePath, "readers", reader);
}

function quoteName(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** Seed a private area once from the previously co-located reader tables. The
 * legacy file is not modified. A failed import rolls back the marker and rows. */
export function openProviderArea(
  statePath: string,
  reader: string,
  migrations: FeatureMigrations,
): DigestDb {
  const db = new DigestDb(
    providerAreaPath(statePath, reader),
    [migrations],
    digestWorkerDbOptions({ busyms: 0 }),
  );
  try {
    db.connection.exec(
      "CREATE TABLE IF NOT EXISTS reader_area_initialized (id INTEGER PRIMARY KEY CHECK(id=1))",
    );
    if (db.connection.prepare("SELECT 1 FROM reader_area_initialized").get()) {
      return db;
    }
    const source = resolve(statePath, "digest.db");
    try {
      Deno.statSync(source);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      db.connection.exec("INSERT INTO reader_area_initialized VALUES(1)");
      return db;
    }
    using legacy = new DatabaseSync(source, { readOnly: true });
    legacy.exec("BEGIN");
    try {
      db.transaction(function importLegacy() {
        const tables = db.connection.prepare(`
          SELECT name FROM sqlite_schema WHERE type='table'
            AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'otk_%'
            AND name <> 'reader_area_initialized'
        `).all();
        for (const { name } of tables) {
          const sourceColumns = new Set(
            legacy.prepare(
              "SELECT name FROM pragma_table_info(?)",
            ).all(name).map(function column(row) {
              return String(row.name);
            }),
          );
          const names = db.connection.prepare(
            "SELECT name FROM pragma_table_info(?) ORDER BY cid",
          ).all(name).map(function column(row) {
            return String(row.name);
          }).filter(function exists(column) {
            return sourceColumns.has(column);
          });
          if (!names.length) continue;
          const columns = names.map(quoteName).join(",");
          const table = quoteName(String(name));
          const placeholders = names.map(function bind() {
            return "?";
          }).join(",");
          const save = db.connection.prepare(
            `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`,
          );
          for (
            const row of legacy.prepare(`SELECT ${columns} FROM ${table}`)
              .iterate()
          ) {
            save.run(...names.map(function value(column) {
              return row[column];
            }));
          }
        }
        db.connection.exec("INSERT INTO reader_area_initialized VALUES(1)");
      });
    } finally {
      legacy.exec("ROLLBACK");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
