// SPDX-License-Identifier: LGPL-3.0-only
import { openExclusiveDatabase } from "@otk/store";
import { basename, dirname, join, relative, resolve } from "@std/path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tryStateLock } from "../../core/state-lock.ts";
import {
  copyDatabase,
  pragma,
  storedRows,
  type TableLayout,
  tableLayouts,
} from "./copy-rows.ts";

/** Room for growth of the new file's page map and everything else on disk. */
export const COMPACT_HEADROOM_BYTES = 64 * 1024 * 1024;
const INCREMENTAL = 2;
const companions = ["-wal", "-shm", "-journal"];

/** Every point at which an interruption leaves a different set of files. */
export type CompactStep =
  | "exclusive"
  | "copied"
  | "verified"
  | "kept"
  | "swapped";

export interface CompactOptions {
  state: string;
  /** Path below the state directory; the serving database when omitted. */
  database?: string;
  apply: boolean;
  freeBytes?(directory: string): number;
  reached?(step: CompactStep): void;
}

export interface CompactReport {
  database: string;
  applied: boolean;
  bytesBefore: number;
  bytesAfter?: number;
  freePages: number;
  pageSize: number;
  incremental: boolean;
  requiredBytes: number;
  availableBytes: number;
  tables?: number;
  rows?: number;
  kept?: string;
}

export interface TableContent {
  rows: number;
  checksum: string;
}

export interface DatabaseContent {
  settings: Record<string, unknown>;
  schema: string;
  tables: Record<string, TableContent>;
}

function fileInfo(path: string): Deno.FileInfo | undefined {
  try {
    return Deno.lstatSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
}

function sameFile(left: Deno.FileInfo, right: Deno.FileInfo): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** The database to compact: a regular file inside the state directory. */
export function compactTarget(state: string, database = "otk.db"): string {
  const root = Deno.realPathSync(state), path = resolve(root, database);
  if (!fileInfo(path)?.isFile || !path.endsWith(".db")) {
    throw new Error(`Not a regular database file: ${path}`);
  }
  const directory = Deno.realPathSync(dirname(path));
  if (relative(root, directory).split(/[\\/]/)[0] === "..") {
    throw new Error(`Database is outside the state directory: ${path}`);
  }
  return join(directory, basename(path));
}

/** SQLite applies a leftover log or journal to whatever file has the name. */
export function requireAlone(path: string): void {
  const found = companions.map((suffix) => path + suffix).filter(fileInfo);
  if (found.length) {
    throw new Error(
      `Unexpected files beside the database: ${found.join(", ")}`,
    );
  }
}

export function requiredBytes(path: string): number {
  return COMPACT_HEADROOM_BYTES + Deno.statSync(path).size +
    (fileInfo(`${path}-wal`)?.size ?? 0);
}

/** The "Available" column of POSIX `df -Pk` for one directory. */
export function availableBytes(output: string): number {
  const blocks = /\s\d+\s+\d+\s+(-?\d+)\s+\d+%\s/
    .exec(output.trimEnd().split("\n").at(-1)!)?.[1];
  if (blocks === undefined) throw new Error(`Unexpected df output: ${output}`);
  return Number(blocks) * 1024;
}

/** The released binary may run programs, but not ask for disk statistics. */
function freeBytes(directory: string): number {
  const { success, stdout, stderr } = new Deno.Command("df", {
    args: ["-Pk", directory],
    env: { LC_ALL: "C" },
  }).outputSync();
  if (!success) throw new Error(new TextDecoder().decode(stderr).trim());
  return availableBytes(new TextDecoder().decode(stdout));
}

/** Count and checksum of every row as stored, one row in memory at a time. */
export function tableContent(
  db: DatabaseSync,
  layout: TableLayout,
): TableContent {
  const encoder = new TextEncoder(), hash = createHash("sha256");
  let rows = 0;
  for (const row of storedRows(db, layout)) {
    for (const value of row) {
      const bytes = value instanceof Uint8Array
        ? value
        : encoder.encode(Object.is(value, -0) ? "-0" : String(value));
      // The length keeps neighbouring values from running into each other.
      hash.update(`${bytes.length}:`);
      hash.update(bytes);
    }
    hash.update("\n");
    rows++;
  }
  return { rows, checksum: hash.digest("hex") };
}

/** Everything a compaction must preserve. */
export function databaseContent(db: DatabaseSync): DatabaseContent {
  const tables = Object.fromEntries(
    tableLayouts(db).map((layout) => [layout.name, tableContent(db, layout)]),
  );
  return {
    settings: Object.fromEntries(
      ["user_version", "application_id", "encoding", "page_size"].map((
        name,
      ) => [
        name,
        pragma(db, name),
      ]),
    ),
    schema: JSON.stringify(
      db.prepare(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
      ).all(),
    ),
    tables,
  };
}

/** Names what differs, so a failed run can be diagnosed. */
export function contentDifferences(
  before: DatabaseContent,
  after: DatabaseContent,
): string[] {
  const differences: string[] = [];
  for (const [name, value] of Object.entries(before.settings)) {
    if (after.settings[name] !== value) differences.push(name);
  }
  if (before.schema !== after.schema) differences.push("schema");
  for (
    const name of new Set([
      ...Object.keys(before.tables),
      ...Object.keys(after.tables),
    ])
  ) {
    const left = before.tables[name], right = after.tables[name];
    if (left?.rows !== right?.rows) {
      differences.push(`${name}: ${left?.rows} -> ${right?.rows} rows`);
    } else if (left.checksum !== right.checksum) {
      differences.push(`${name}: different content`);
    }
  }
  return differences;
}

function verifyCopy(copy: string, before: DatabaseContent): void {
  using db = new DatabaseSync(copy, { readOnly: true });
  const problems = db.prepare("PRAGMA integrity_check").all()
    .map((row) => String(row.integrity_check));
  if (problems.length !== 1 || problems[0] !== "ok") {
    throw new Error(`The copy is damaged: ${problems.slice(0, 5).join("; ")}`);
  }
  if (Number(pragma(db, "auto_vacuum")) !== INCREMENTAL) {
    throw new Error("The copy cannot return freed pages");
  }
  const differences = contentDifferences(before, databaseContent(db));
  if (differences.length) {
    throw new Error(`The copy differs: ${differences.join("; ")}`);
  }
}

function sync(path: string): void {
  using file = Deno.openSync(path);
  file.syncSync();
}

function removeCopy(copy: string): void {
  for (const path of [copy, ...companions.map((suffix) => copy + suffix)]) {
    if (fileInfo(path)) Deno.removeSync(path);
  }
}

/** The new file is private from its first byte and ends up like the original. */
function createCopy(source: DatabaseSync, path: string, copy: string): void {
  copyDatabase(source, copy);
  const original = Deno.statSync(path), current = Deno.statSync(copy);
  if (original.uid !== current.uid || original.gid !== current.gid) {
    Deno.chownSync(copy, original.uid, original.gid);
  }
  // After the owner: changing that may clear mode bits.
  Deno.chmodSync(copy, original.mode! & 0o7777);
}

/** The database name always refers to a complete file. The original gets a
 * second name first, then the copy takes over the database name. */
function swap(
  path: string,
  copy: string,
  kept: string,
  reached: (step: CompactStep) => void,
): void {
  const directory = dirname(path);
  sync(copy);
  requireAlone(copy);
  Deno.linkSync(path, kept);
  sync(directory);
  reached("kept");
  try {
    requireAlone(path);
    Deno.renameSync(copy, path);
  } catch (error) {
    Deno.removeSync(kept);
    throw error;
  }
  reached("swapped");
  try {
    requireAlone(path);
  } catch (error) {
    Deno.renameSync(kept, path);
    sync(directory);
    throw error;
  }
  sync(directory);
}

/** An interrupted write leaves its journal, and only a writable connection can
 * undo that write. A preview writes nothing, so it cannot. */
function recoverInterrupted(path: string, apply: boolean): void {
  const journal = `${path}-journal`;
  if (!fileInfo(journal)) return;
  if (!apply) {
    throw new Error(
      `An interrupted write left ${journal}. Run with --apply, or start and stop OTK, to undo it`,
    );
  }
  openExclusiveDatabase(path).close();
}

/** Refuse a kept original. A second name of the current file is only what an
 * interrupted run left before the copy took over. */
function requireNoKept(path: string, kept: string, apply: boolean): void {
  const existing = fileInfo(kept);
  if (!existing) return;
  if (!sameFile(existing, Deno.lstatSync(path))) {
    throw new Error(
      `An earlier compaction kept the original as ${kept}. Move or remove it first`,
    );
  }
  if (apply) Deno.removeSync(kept);
}

/** Rewrites one database of a stopped OTK without its free pages, in the format
 * that can return freed pages later. Previews unless told to apply. */
export async function compactDatabase(
  options: CompactOptions,
): Promise<CompactReport> {
  const path = compactTarget(options.state, options.database);
  using lock = await tryStateLock(options.state);
  if (!lock) throw new Error("Stop OTK first");
  const directory = dirname(path);
  const copy = `${path}.compacting`, kept = `${path}.pre-compact`;
  const reached = options.reached ?? (() => {});
  requireNoKept(path, kept, options.apply);
  if (options.apply) removeCopy(copy);
  recoverInterrupted(path, options.apply);
  const report = previewCompaction(
    path,
    (options.freeBytes ?? freeBytes)(directory),
  );
  if (report.availableBytes < report.requiredBytes) {
    throw new Error(
      `Not enough free disk space: ${report.availableBytes} bytes available, ${report.requiredBytes} needed`,
    );
  }
  if (!options.apply) return report;
  const source = openExclusiveDatabase(path);
  try {
    requireAlone(path);
    reached("exclusive");
    const before = databaseContent(source);
    try {
      createCopy(source, path, copy);
      reached("copied");
      verifyCopy(copy, before);
      reached("verified");
      swap(path, copy, kept, reached);
    } catch (error) {
      removeCopy(copy);
      throw error;
    }
    const tables = Object.values(before.tables);
    return {
      ...report,
      applied: true,
      incremental: true,
      bytesAfter: Deno.statSync(path).size,
      tables: tables.length,
      rows: tables.reduce((sum, table) => sum + table.rows, 0),
      kept,
    };
  } finally {
    source.close();
  }
}

function previewCompaction(
  path: string,
  availableBytes: number,
): CompactReport {
  using db = new DatabaseSync(path, { readOnly: true });
  tableLayouts(db);
  return {
    database: path,
    applied: false,
    bytesBefore: Deno.statSync(path).size,
    freePages: Number(pragma(db, "freelist_count")),
    pageSize: Number(pragma(db, "page_size")),
    incremental: Number(pragma(db, "auto_vacuum")) === INCREMENTAL,
    requiredBytes: requiredBytes(path),
    availableBytes,
  };
}

function shellQuote(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

export function describeCompaction(report: CompactReport): string {
  const { database, kept } = report;
  if (!kept) {
    return `Dry run: ${
      JSON.stringify(report)
    }\nRun again with --apply to compact.`;
  }
  const [name, original] = [database, kept].map(shellQuote);
  const logs = companions.map((suffix) => shellQuote(database + suffix));
  return [
    `Apply: ${JSON.stringify(report)}`,
    `Kept the original as ${kept}. Nothing removes it for you.`,
    "To go back, stop OTK first. Everything written after this run is lost:",
    `  rm -f ${logs.join(" ")} && mv ${original} ${name}`,
    "Once OTK works with the new file, free the space:",
    `  rm ${original}`,
  ].join("\n");
}
