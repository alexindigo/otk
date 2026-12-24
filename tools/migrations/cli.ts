// SPDX-License-Identifier: LGPL-3.0-only
import { compactDatabase, describeCompaction } from "./compact-database.ts";
import { migrateLegacyIds } from "./opencode-v1-legacy-ids.ts";
import { migrateV1ToV2 } from "./opencode-v1-to-v2.ts";
import { migrateState } from "./state.ts";

const legacy = "opencode-v1-legacy-ids";
const transition = "opencode-v1-to-v2";
const compaction = "compact-database";
const usage = `Usage: otk migrate ${legacy} --state <dir> [--apply]\n` +
  `       otk migrate ${transition} --state <dir> --opencode-db <path> [--apply]\n` +
  `       otk migrate ${compaction} --state <dir> [--database <file>] [--apply]`;

export function parseMigrationArgs([tool, ...args]: readonly string[]) {
  if (tool !== legacy && tool !== transition) throw new Error(usage);
  let state: string | undefined, native: string | undefined, apply = false;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === "--apply" && !apply) {
      apply = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (option === "--state" && state === undefined) state = value;
    else if (option === "--opencode-db" && tool === transition && !native) {
      native = value;
    } else throw new Error(usage);
  }
  if (!state || (tool === transition && !native)) throw new Error(usage);
  return { tool, state, native, apply };
}

export function parseCompactionArgs([tool, ...args]: readonly string[]) {
  if (tool !== compaction) throw new Error(usage);
  let state: string | undefined, database: string | undefined, apply = false;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === "--apply" && !apply) {
      apply = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (option === "--state" && state === undefined) state = value;
    else if (option === "--database" && database === undefined) {
      database = value;
    } else throw new Error(usage);
  }
  if (!state) throw new Error(usage);
  return { state, database, apply };
}

export async function runMigrationCommand(
  args: readonly string[],
): Promise<number> {
  if (args[0] === compaction) {
    console.log(
      describeCompaction(await compactDatabase(parseCompactionArgs(args))),
    );
    return 0;
  }
  const { tool, state, native, apply } = parseMigrationArgs(args);
  const result = await migrateState(
    state,
    tool,
    apply,
    function rewrite(store) {
      return native === undefined
        ? migrateLegacyIds(store)
        : migrateV1ToV2(store, native);
    },
  );
  console.log(`${apply ? "Apply" : "Dry run"}: ${JSON.stringify(result)}`);
  return result.collisionsRejected ? 1 : 0;
}
