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

function readAppliedVersion(
  db: DatabaseSync,
  migrations: FeatureMigrations,
): number {
  const hasTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='otk_migrations'",
  ).get();
  if (!hasTable) return 0;
  const rows = db.prepare(
    "SELECT version FROM otk_migrations WHERE feature=? ORDER BY version",
  ).all(migrations.feature);
  for (const [index, row] of rows.entries()) {
    if (row.version !== index + 1 || index >= migrations.migrations.length) {
      throw new Error(
        `Unsupported digest.db feature ${migrations.feature} version ${row.version}: expected contiguous versions 1..${migrations.migrations.length}`,
      );
    }
  }
  return rows.length;
}

function applyMigrationRange(
  db: DatabaseSync,
  migrations: FeatureMigrations,
  fromVersion: number,
  toVersion: number,
): void {
  if (fromVersion >= toVersion) return;
  const insert = db.prepare(
    "INSERT INTO otk_migrations(feature,version) VALUES(?,?)",
  );
  for (const migration of migrations.migrations.slice(fromVersion, toVersion)) {
    const sql = migration.sql instanceof URL
      ? Deno.readTextFileSync(migration.sql)
      : migration.sql;
    db.exec(sql);
    insert.run(migrations.feature, migration.version);
  }
}

function copyLegacyTables(dest: DatabaseSync, legacy: DatabaseSync): void {
  const tables = dest.prepare(`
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
    const names = dest.prepare(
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
    const save = dest.prepare(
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
}

/** Seed a private area once from the previously co-located reader tables. The
 * legacy file is not modified. A failed import rolls back the marker and rows. */
export async function openProviderArea(
  statePath: string,
  reader: string,
  migrations: FeatureMigrations,
): Promise<DigestDb> {
  const db = new DigestDb(
    providerAreaPath(statePath, reader),
    [],
    digestWorkerDbOptions({ busyms: 0 }),
  );
  try {
    db.connection.exec(
      "CREATE TABLE IF NOT EXISTS reader_area_initialized (id INTEGER PRIMARY KEY CHECK(id=1))",
    );
    if (db.connection.prepare("SELECT 1 FROM reader_area_initialized").get()) {
      db.transaction(function upgradeArea() {
        const current = readAppliedVersion(db.connection, migrations);
        applyMigrationRange(
          db.connection,
          migrations,
          current,
          migrations.migrations.length,
        );
      });
      return db;
    }
    const source = resolve(statePath, "digest.db");
    let hasLegacy = true;
    try {
      Deno.statSync(source);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      hasLegacy = false;
    }
    if (!hasLegacy) {
      db.transaction(function initFresh() {
        const current = readAppliedVersion(db.connection, migrations);
        applyMigrationRange(
          db.connection,
          migrations,
          current,
          migrations.migrations.length,
        );
        db.connection.exec("INSERT INTO reader_area_initialized VALUES(1)");
      });
      return db;
    }
    using legacy = new DatabaseSync(source, { readOnly: true });
    legacy.exec("BEGIN");
    try {
      const legacyVersion = readAppliedVersion(legacy, migrations);
      db.transaction(function importLegacy() {
        const current = readAppliedVersion(db.connection, migrations);
        // Create schema at the legacy DB's applied version before copying rows,
        // then run any pending provider data migrations against imported rows.
        applyMigrationRange(db.connection, migrations, current, legacyVersion);
        if (legacyVersion > 0) copyLegacyTables(db.connection, legacy);
        applyMigrationRange(
          db.connection,
          migrations,
          Math.max(current, legacyVersion),
          migrations.migrations.length,
        );
        db.connection.exec("INSERT INTO reader_area_initialized VALUES(1)");
      });
    } finally {
      legacy.exec("ROLLBACK");
    }
    return db;
  } catch (error) {
    try {
      await db.close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Reader area startup and cleanup failed",
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}
